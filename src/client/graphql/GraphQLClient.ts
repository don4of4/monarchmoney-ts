import { createHash } from 'crypto'
import fetch, { Headers } from 'node-fetch'
import { 
  logger, 
  MonarchGraphQLError, 
  MonarchAPIError,
  MonarchRateLimitError,
  MonarchTimeoutError,
  handleHTTPResponse, 
  retryWithBackoff 
} from '../../utils'
import { GraphQLResponse, GraphQLError } from '../../types'
import { AuthenticationService } from '../auth'
import { MultiLevelCache } from '../../cache'

export interface GraphQLRequestOptions {
  cache?: boolean
  cacheTTL?: number
  timeout?: number
  retries?: number
}

export interface RateLimitConfig {
  requestsPerMinute: number
  burstLimit: number
}

const RATE_WINDOW_MS = 60000

export class GraphQLClient {
  private baseUrl: string
  private auth: AuthenticationService
  private cache?: MultiLevelCache
  private timeout: number
  private lastRequestTime = 0
  private readonly minRequestInterval = 250 // 250ms for more human-like behavior
  private readonly rateLimitConfig: RateLimitConfig
  private requestTimes: number[] = []
  private nextSteadySlot = 0
  private rateLimitQueue: Promise<void> = Promise.resolve()
  private cacheGeneration = 0
  
  // Enhanced performance features
  private requestDeduplication = new Map<string, Promise<unknown>>()
  private requestQueue: Array<() => Promise<void>> = []
  private isProcessingQueue = false
  private readonly maxConcurrentRequests = 3
  private activeRequestCount = 0

  constructor(
    baseUrl: string,
    auth: AuthenticationService,
    cache?: MultiLevelCache,
    timeout: number = 30000,
    rateLimit: RateLimitConfig = { requestsPerMinute: 60, burstLimit: 10 }
  ) {
    this.baseUrl = `${baseUrl}/graphql`
    this.auth = auth
    this.cache = cache
    this.timeout = timeout
    this.rateLimitConfig = {
      requestsPerMinute: Math.max(1, rateLimit.requestsPerMinute),
      burstLimit: Math.max(1, rateLimit.burstLimit)
    }
  }

  setTimeout(timeoutMs: number): void {
    this.timeout = timeoutMs
  }

  async query<T = unknown>(
    query: string,
    variables?: Record<string, unknown>,
    options: GraphQLRequestOptions = {}
  ): Promise<T> {
    const {
      cache = true,
      cacheTTL,
      timeout = this.timeout,
      retries = 3
    } = options

    // Generate cache key
    const cacheKey = cache && this.cache ? 
      this.generateCacheKey('query', query, variables) : null

    // Try cache first
    if (cacheKey && this.cache) {
      const cached = this.cache.get<T>(cacheKey)
      if (cached !== undefined) {
        logger.debug(`GraphQL cache HIT: ${cacheKey}`)
        return cached
      }
    }

    // Request deduplication - check if identical request is in progress
    const deduplicationKey = this.generateCacheKey('query', query, variables)
    if (this.requestDeduplication.has(deduplicationKey)) {
      logger.debug(`Request deduplication HIT: ${deduplicationKey}`)
      return this.requestDeduplication.get(deduplicationKey) as Promise<T>
    }

    const generation = this.cacheGeneration

    // Create and store deduplication promise
    const requestPromise = this.executeWithQueue<T>(async () => {
      return retryWithBackoff(async () => {
        return this.executeQuery<T>(query, variables, timeout)
      }, retries)
    })

    this.requestDeduplication.set(deduplicationKey, requestPromise)

    try {
      const result = await requestPromise

      // Cache result, unless a mutation ran while it was being fetched
      if (cacheKey && this.cache && result && generation === this.cacheGeneration) {
        this.cache.set(cacheKey, result, cacheTTL)
        logger.debug(`GraphQL cache SET: ${cacheKey}`)
      }

      return result
    } finally {
      // Clean up deduplication entry
      if (this.requestDeduplication.get(deduplicationKey) === requestPromise) {
        this.requestDeduplication.delete(deduplicationKey)
      }
    }
  }

  async mutation<T = unknown>(
    mutation: string,
    variables?: Record<string, unknown>,
    options: GraphQLRequestOptions = {}
  ): Promise<T> {
    const { timeout = this.timeout, retries = 3 } = options

    try {
      // A 5xx or a timeout does not say whether the change was applied, and sending
      // it again could apply it twice. Only a 429 is certain not to have run.
      return await this.executeWithQueue<T>(async () => {
        return retryWithBackoff(async () => {
          return this.executeQuery<T>(mutation, variables, timeout)
        }, retries, undefined, undefined, error => error instanceof MonarchRateLimitError)
      })
    } catch (error) {
      if (error instanceof MonarchTimeoutError) {
        throw new MonarchTimeoutError(`${error.message}. The change may still have been applied; check before trying again`)
      }
      throw error
    } finally {
      this.invalidateCacheAfterMutation()
    }
  }

  /**
   * Wait for the next request slot. Callers are served strictly one after the
   * other, so concurrent requests cannot all claim the same slot.
   */
  private rateLimit(): Promise<void> {
    const turn = this.rateLimitQueue.then(() => this.takeRequestSlot())
    this.rateLimitQueue = turn
    return turn
  }

  private async takeRequestSlot(): Promise<void> {
    const { requestsPerMinute, burstLimit } = this.rateLimitConfig
    const refillInterval = RATE_WINDOW_MS / requestsPerMinute
    const now = Date.now()

    this.requestTimes = this.requestTimes.filter(time => now - time < RATE_WINDOW_MS)

    // Up to burstLimit requests may run ahead of the steady rate
    const burstReadyAt = this.nextSteadySlot - (burstLimit - 1) * refillInterval
    // Never more than requestsPerMinute in any one minute, burst included
    const windowReadyAt = this.requestTimes.length >= requestsPerMinute
      ? this.requestTimes[this.requestTimes.length - requestsPerMinute] + RATE_WINDOW_MS
      : 0
    // Keep requests apart, with some randomness to make it more human-like
    const spacingReadyAt = this.lastRequestTime + this.minRequestInterval + Math.random() * 50

    const waitTime = Math.max(burstReadyAt, windowReadyAt, spacingReadyAt) - now
    if (waitTime > 0) {
      logger.debug(`Rate limit: waiting ${Math.ceil(waitTime)}ms`)
      await new Promise(resolve => setTimeout(resolve, Math.ceil(waitTime)))
    }

    this.lastRequestTime = Date.now()
    this.requestTimes.push(this.lastRequestTime)
    this.nextSteadySlot = Math.max(this.lastRequestTime, this.nextSteadySlot) + refillInterval
  }

  private async executeQuery<T>(
    query: string,
    variables?: Record<string, unknown>,
    timeout: number = this.timeout
  ): Promise<T> {
    const response = await this.send({
      query: query.trim(),
      variables: variables || {},
      operationName: null // The web UI sends null for operationName when not specified
    }, timeout)

    // Debug: Log response details
    logger.debug(`GraphQL Response: ${response.status} ${response.statusText}`)
    logger.debug('GraphQL Response Body:', response.text)

    handleHTTPResponse(response)

    const data = this.parseResponse<T>(response.text)

    if (data.errors && data.errors.length > 0) {
      this.handleGraphQLErrors(data.errors)
    }

    if (!data.data) {
      throw new MonarchGraphQLError('No data returned from GraphQL query')
    }

    return data.data
  }

  /** Send one request and read the whole response, giving up after `timeout` ms. */
  private async send(
    requestBody: Record<string, unknown>,
    timeout: number
  ): Promise<{ status: number; statusText: string; headers: Headers; text: string }> {
    // Add rate limiting BEFORE the request like Python library
    await this.rateLimit()

    // Ensure we have a valid session
    await this.auth.ensureValidSession()

    const token = this.auth.getToken()
    if (!token) {
      throw new MonarchAPIError('No authentication token available')
    }

    const requestHeaders = {
      'Content-Type': 'application/json',
      'Authorization': `Token ${token}`,
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36',
      'Accept': 'application/json',
      'Client-Platform': 'web',
      'Origin': 'https://app.monarch.com',
      'monarch-client': 'monarch-core-web-app-graphql',
      'monarch-client-version': 'v1.0.1483',
      'device-uuid': this.auth.getDeviceUuid() || 'unknown',
      'x-cio-client-platform': 'web',
      'x-cio-site-id': '2598be4aa410159198b2',
      'x-gist-user-anonymous': 'false'
    }

    logger.debug('GraphQL Request Details:', {
      url: this.baseUrl,
      headers: { ...requestHeaders, Authorization: 'Token ***' },
      body: requestBody
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const response = await fetch(this.baseUrl, {
        method: 'POST',
        headers: requestHeaders,
        body: JSON.stringify(requestBody),
        signal: controller.signal
      })
      return {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        text: await response.text()
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new MonarchTimeoutError(`Request timeout: no complete response within ${timeout}ms`)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private parseResponse<T>(responseText: string): GraphQLResponse<T> {
    try {
      return JSON.parse(responseText) as GraphQLResponse<T>
    } catch (parseError) {
      logger.error('Failed to parse GraphQL response as JSON:', parseError)
      throw new MonarchAPIError(`Invalid JSON response: ${responseText}`)
    }
  }

  private handleGraphQLErrors(errors: GraphQLError[]): never {
    const firstError = errors[0]
    const message = firstError.message || 'GraphQL error occurred'

    // Check for authentication errors
    if (message.toLowerCase().includes('unauthorized') || 
        message.toLowerCase().includes('authentication') ||
        message.toLowerCase().includes('token')) {
      // Clear session and throw auth error
      this.auth.deleteSession()
      throw new MonarchAPIError('Authentication failed - session expired', 401)
    }

    // Log all errors for debugging
    logger.error('GraphQL errors:', errors)

    throw new MonarchGraphQLError(message, errors)
  }

  private generateCacheKey(
    type: 'query' | 'mutation',
    operation: string,
    variables?: Record<string, unknown>
  ): string {
    // Different queries share an operation name, so the text is part of the key
    const textHash = createHash('sha256').update(operation).digest('hex').slice(0, 16)
    const operationName = `${this.extractOperationName(operation) || type}#${textHash}`
    
    if (!variables || Object.keys(variables).length === 0) {
      return operationName
    }

    // Sort variables for consistent caching
    const sortedVars = Object.keys(variables)
      .sort()
      .reduce((sorted, key) => {
        sorted[key] = variables[key]
        return sorted
      }, {} as Record<string, unknown>)

    return `${operationName}:${JSON.stringify(sortedVars)}`
  }

  private extractOperationName(operation: string): string | null {
    // Extract operation name from GraphQL query/mutation
    const match = operation.match(/(?:query|mutation)\s+(\w+)/)
    return match ? match[1] : null
  }

  /**
   * Drop every cached response once a mutation has been sent. One change can show
   * up in any query (a rule edit alters rules, transactions, budgets and cash flow).
   * Reads still in flight may hold data from before the change, so they are neither
   * cached nor shared with later callers.
   */
  private invalidateCacheAfterMutation(): void {
    this.cacheGeneration++
    this.requestDeduplication.clear()
    this.cache?.clear()
  }

  // Batch multiple queries
  async batchQuery<T = unknown>(
    queries: Array<{
      query: string
      variables?: Record<string, unknown>
      operationName?: string
    }>,
    options: GraphQLRequestOptions = {}
  ): Promise<T[]> {
    // Execute queries in parallel
    const promises = queries.map(({ query, variables, operationName: _operationName }) => 
      this.query<T>(query, variables, { ...options, cache: false })
    )

    const results = await Promise.allSettled(promises)

    // Check for failures
    const failures = results
      .map((result, index) => ({ result, index }))
      .filter(({ result }) => result.status === 'rejected')

    if (failures.length > 0) {
      logger.warn(`${failures.length} out of ${queries.length} batch queries failed`)
      
      // If more than half failed, throw the first error
      if (failures.length > queries.length / 2) {
        const firstFailure = failures[0]
        if (firstFailure.result.status === 'rejected') {
          throw (firstFailure.result as PromiseRejectedResult).reason
        }
      }
    }

    // Return successful results (with undefined for failures)
    return results.map(result => 
      result.status === 'fulfilled' ? result.value : undefined
    ) as T[]
  }

  // Execute raw GraphQL with minimal processing
  async raw<T = unknown>(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<GraphQLResponse<T>> {
    const isMutation = /^\s*mutation\b/.test(query)
    try {
      const response = await this.send({
        query: query.trim(),
        variables: variables || {}
      }, this.timeout)

      handleHTTPResponse(response)

      return this.parseResponse<T>(response.text)
    } finally {
      if (isMutation) this.invalidateCacheAfterMutation()
    }
  }

  // Clear all cached GraphQL responses
  clearCache(): void {
    this.cache?.clear()
    logger.debug('GraphQL cache cleared')
  }

  // Execute request with concurrency control and queue management
  private async executeWithQueue<T>(execute: () => Promise<T>): Promise<T> {
    // If under concurrency limit, execute immediately
    if (this.activeRequestCount < this.maxConcurrentRequests) {
      this.activeRequestCount++
      try {
        const result = await execute()
        return result
      } finally {
        this.activeRequestCount--
        // Process queued requests
        this.processQueue()
      }
    }

    // Otherwise queue the request
    return new Promise<T>((resolve, reject) => {
      this.requestQueue.push(async () => {
        try {
          const result = await execute()
          resolve(result)
        } catch (error) {
          reject(error)
        }
      })
    })
  }

  private processQueue(): void {
    if (this.isProcessingQueue || this.requestQueue.length === 0) {
      return
    }

    this.isProcessingQueue = true

    // Process requests while under concurrency limit
    while (this.requestQueue.length > 0 && this.activeRequestCount < this.maxConcurrentRequests) {
      const request = this.requestQueue.shift()
      if (request) {
        this.activeRequestCount++
        
        // Execute request asynchronously
        request().finally(() => {
          this.activeRequestCount--
          // Continue processing queue
          setImmediate(() => this.processQueue())
        })
      }
    }

    this.isProcessingQueue = false
  }

  // Advanced analytics for performance monitoring
  getPerformanceStats(): {
    cacheStats: ReturnType<MultiLevelCache['getStats']> | null
    requestStats: {
      activeRequests: number
      queuedRequests: number
      deduplicatedRequests: number
      averageRequestInterval: number
      burstProtectionEngagements: number
    }
  } {
    // Calculate average request interval from recent requests
    const recentRequests = this.requestTimes.slice(-10)
    let averageInterval = 0
    if (recentRequests.length > 1) {
      const intervals = []
      for (let i = 1; i < recentRequests.length; i++) {
        intervals.push(recentRequests[i] - recentRequests[i - 1])
      }
      averageInterval = intervals.reduce((sum, interval) => sum + interval, 0) / intervals.length
    }

    return {
      cacheStats: this.cache?.getStats() || null,
      requestStats: {
        activeRequests: this.activeRequestCount,
        queuedRequests: this.requestQueue.length,
        deduplicatedRequests: this.requestDeduplication.size,
        averageRequestInterval: Math.round(averageInterval),
        burstProtectionEngagements: 0 // Could add counter for this
      }
    }
  }

  // Get cache statistics (backward compatibility)
  getCacheStats(): ReturnType<MultiLevelCache['getStats']> | null {
    return this.cache?.getStats() || null
  }

  // Preload common queries for better performance
  async preloadCommonQueries(): Promise<void> {
    const commonQueries = [
      { query: 'query GetMe { me { id email displayName } }' },
      { query: 'query GetCategories { categories { id name icon } }' },
      { query: 'query GetAccounts { accounts { id displayName displayType } }' }
    ]

    logger.debug('Preloading common queries for better performance...')
    
    const preloadPromises = commonQueries.map(({ query }) => 
      this.query(query, {}, { cache: true, cacheTTL: 300000 }) // 5 min cache
        .catch(error => {
          logger.debug(`Preload failed for query: ${error.message}`)
          return null
        })
    )

    await Promise.allSettled(preloadPromises)
    logger.debug('Common queries preloaded')
  }
}