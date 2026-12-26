import { GraphQLClient } from '../../client/graphql'
import {
  Account,
  AccountBalance,
  AccountHolding,
  CreateAccountInput,
  UpdateAccountInput
} from '../../types'
import {
  GET_ACCOUNT_DETAILS,
  GET_ACCOUNT_HISTORY,
  GET_ACCOUNT_TYPE_OPTIONS,
  GET_HOLDINGS,
  GET_NET_WORTH_HISTORY,
  GET_RECENT_BALANCES
} from '../../client/graphql/operations'
import { getQueryForVerbosity, VerbosityLevel } from '../../client/graphql/operations'
import {
  validateAccountId,
  // validateDate,
  validateDateRange,
  logger
} from '../../utils'

export interface AccountsAPI {
  getAll(options?: { includeHidden?: boolean; verbosity?: VerbosityLevel }): Promise<Account[]>
  getById(id: string): Promise<Account>
  /**
   * Signed balances of every account. Without dates: the current balance of
   * each. With dates: one entry per account and day, through today unless
   * endDate is given; endDate alone means that single day.
   */
  getBalances(startDate?: string, endDate?: string): Promise<AccountBalance[]>
  getTypeOptions(): Promise<{ types: Array<{ id: number; name: string; display: string }>, subtypes: Array<{ id: number; name: string; display: string; typeId: number }> }>
  /** Signed daily balances of one account: all that Monarch has, or those within the dates. */
  getHistory(accountId: string, startDate?: string, endDate?: string): Promise<AccountBalance[]>
  /** Securities held now, in every account or in one. */
  getHoldings(accountId?: string): Promise<AccountHolding[]>
  getNetWorthHistory(startDate?: string, endDate?: string): Promise<Array<{ date: string; netWorth: number; assets: number; liabilities: number }>>
  createManualAccount(input: CreateAccountInput): Promise<Account>
  updateAccount(id: string, updates: UpdateAccountInput): Promise<Account>
  deleteAccount(id: string): Promise<boolean>
  requestRefresh(accountIds?: string[]): Promise<boolean>
  isRefreshComplete(refreshId?: string): Promise<boolean>
}

const localDate = (now = new Date()): string =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')

/** Whole days in UTC, so a clock change cannot shift the date. */
const addDays = (date: string, days: number): string =>
  new Date(Date.parse(date) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

export class AccountsAPIImpl implements AccountsAPI {
  constructor(private graphql: GraphQLClient) {}

  async getAll(options: { includeHidden?: boolean; verbosity?: VerbosityLevel } = {}): Promise<Account[]> {
    const { includeHidden = false, verbosity = 'standard' } = options;
    logger.debug('Fetching all accounts', options)

    try {
      // Select appropriate query based on verbosity
      const query = getQueryForVerbosity('accounts', verbosity);

      const response = await this.graphql.query<{
        accounts: Account[]
      }>(query, {}, { cache: true, cacheTTL: 300000 }) // 5 minutes

      let accounts = response.accounts;

      // Filter out hidden accounts if requested
      if (!includeHidden) {
        accounts = accounts.filter((account: Account) => !account.isHidden);
      }

      return accounts;
    } catch (error) {
      logger.error('Failed to fetch accounts', error)
      throw error
    }
  }

  async getById(id: string): Promise<Account> {
    validateAccountId(id)
    logger.debug(`Fetching account: ${id}`)

    try {
      const response = await this.graphql.query<{
        account: Account
      }>(GET_ACCOUNT_DETAILS, { id }, { cache: true, cacheTTL: 300000 })

      return response.account
    } catch (error) {
      logger.error(`Failed to fetch account ${id}`, error)
      throw error
    }
  }

  async getBalances(startDate?: string, endDate?: string): Promise<AccountBalance[]> {
    validateDateRange(startDate, endDate)
    logger.debug('Fetching account balances', { startDate, endDate })

    try {
      if (!startDate && !endDate) {
        const accounts = await this.getAll({ includeHidden: true, verbosity: 'standard' }) as Account[]
        const today = localDate()

        return accounts.map((account: Account) => ({
          accountId: account.id,
          date: today,
          balance: account.currentBalance
        }))
      }

      const start = (startDate ?? endDate) as string
      const response = await this.graphql.query<{
        accounts: Array<{ id: string; recentBalances: Array<number | null> | null }>
      }>(GET_RECENT_BALANCES, { startDate: start }, { cache: true, cacheTTL: 300000 })

      // recentBalances has one signed balance per day, from startDate through
      // today. Accounts without a balance history have an empty list.
      return response.accounts.flatMap(({ id, recentBalances }) =>
        (recentBalances ?? []).flatMap((balance, day) => {
          const date = addDays(start, day)
          return balance === null || (endDate && date > endDate) ? [] : [{ accountId: id, date, balance }]
        })
      )
    } catch (error) {
      logger.error('Failed to fetch account balances', error)
      throw error
    }
  }

  async getTypeOptions(): Promise<{
    types: Array<{ id: number; name: string; display: string }>
    subtypes: Array<{ id: number; name: string; display: string; typeId: number }>
  }> {
    logger.debug('Fetching account type options')

    try {
      const response = await this.graphql.query<{
        accountTypeOptions: {
          types: Array<{ id: number; name: string; display: string }>
          subtypes: Array<{ id: number; name: string; display: string; typeId: number }>
        }
      }>(GET_ACCOUNT_TYPE_OPTIONS, {}, { cache: true, cacheTTL: 1800000 }) // 30 minutes

      return response.accountTypeOptions
    } catch (error) {
      logger.error('Failed to fetch account type options', error)
      throw error
    }
  }

  async getHistory(accountId: string, startDate?: string, endDate?: string): Promise<AccountBalance[]> {
    validateAccountId(accountId)
    validateDateRange(startDate, endDate)
    logger.debug(`Fetching account history: ${accountId}`, { startDate, endDate })

    try {
      const response = await this.graphql.query<{
        account: { id: string } | null
        snapshots: Array<{ date: string; signedBalance: number }>
      }>(GET_ACCOUNT_HISTORY, { id: accountId }, { cache: true, cacheTTL: 300000 })

      if (!response.account) {
        throw new Error(`Account ${accountId} not found`)
      }

      return response.snapshots
        .filter(({ date }) => (!startDate || date >= startDate) && (!endDate || date <= endDate))
        .map(({ date, signedBalance }) => ({ accountId, date, balance: signedBalance }))
    } catch (error) {
      logger.error(`Failed to fetch account history for ${accountId}`, error)
      throw error
    }
  }

  async getHoldings(accountId?: string): Promise<AccountHolding[]> {
    if (accountId !== undefined) validateAccountId(accountId)
    logger.debug('Fetching holdings', { accountId })

    try {
      const response = await this.graphql.query<{
        portfolio: { aggregateHoldings: { edges: Array<{ node: { holdings: AccountHolding[] } }> } }
      }>(GET_HOLDINGS, { portfolioInput: {} }, { cache: true, cacheTTL: 300000 })

      return response.portfolio.aggregateHoldings.edges
        .flatMap(({ node }) => node.holdings)
        .filter(({ account }) => accountId === undefined || account.id === accountId)
    } catch (error) {
      logger.error('Failed to fetch holdings', error)
      throw error
    }
  }

  async getNetWorthHistory(startDate?: string, endDate?: string): Promise<Array<{
    date: string
    netWorth: number
    assets: number
    liabilities: number
  }>> {
    validateDateRange(startDate, endDate)
    logger.debug('Fetching net worth history', { startDate, endDate })

    try {
      // Build filters object according to HAR pattern
      const filters: Record<string, any> = {}
      if (startDate !== undefined) filters.startDate = startDate
      if (endDate !== undefined) filters.endDate = endDate
      filters.useAdaptiveGranularity = true

      const response = await this.graphql.query<{
        aggregateSnapshots: Array<{
          date: string
          balance: number
          assetsBalance: number
          liabilitiesBalance: number
        }>
      }>(GET_NET_WORTH_HISTORY, { filters }, { cache: true, cacheTTL: 600000 }) // 10 minutes

      // Map the response to the expected format
      return response.aggregateSnapshots.map(item => ({
        date: item.date,
        netWorth: item.balance,
        assets: item.assetsBalance,
        liabilities: item.liabilitiesBalance
      }))
    } catch (error) {
      logger.error('Failed to fetch net worth history', error)
      throw error
    }
  }

  async createManualAccount(input: CreateAccountInput): Promise<Account> {
    logger.debug('Creating manual account', input)

    try {
      const CREATE_MANUAL_ACCOUNT = `
        mutation CreateManualAccount(
          $name: String!,
          $typeName: String!,
          $subtypeName: String!,
          $balance: Float!,
          $includeInNetWorth: Boolean,
          $isAsset: Boolean
        ) {
          createManualAccount(
            name: $name,
            typeName: $typeName,
            subtypeName: $subtypeName,
            balance: $balance,
            includeInNetWorth: $includeInNetWorth,
            isAsset: $isAsset
          ) {
            account {
              id
              displayName
              currentBalance
              includeInNetWorth
              isAsset
              type {
                id
                name
                display
              }
              subtype {
                id
                name
                display
              }
            }
            errors {
              message
              field
            }
          }
        }
      `

      const response = await this.graphql.mutation<{
        createManualAccount: {
          account: Account
          errors?: Array<{ message: string; field?: string }>
        }
      }>(CREATE_MANUAL_ACCOUNT, {
        name: input.name,
        typeName: input.typeName,
        subtypeName: input.subtypeName,
        balance: input.balance,
        includeInNetWorth: input.includeInNetWorth ?? true,
        isAsset: input.isAsset ?? true
      })

      if (response.createManualAccount.errors && response.createManualAccount.errors.length > 0) {
        const error = response.createManualAccount.errors[0]
        throw new Error(`Failed to create account: ${error.message}`)
      }

      return response.createManualAccount.account
    } catch (error) {
      logger.error('Failed to create manual account', error)
      throw error
    }
  }

  async updateAccount(id: string, updates: UpdateAccountInput): Promise<Account> {
    validateAccountId(id)
    logger.debug(`Updating account: ${id}`, updates)

    try {
      const UPDATE_ACCOUNT = `
        mutation UpdateAccount(
          $id: ID!,
          $displayName: String,
          $isHidden: Boolean,
          $includeInNetWorth: Boolean,
          $currentBalance: Float
        ) {
          updateAccount(
            id: $id,
            displayName: $displayName,
            isHidden: $isHidden,
            includeInNetWorth: $includeInNetWorth,
            currentBalance: $currentBalance
          ) {
            account {
              id
              displayName
              currentBalance
              includeInNetWorth
              isHidden
              updatedAt
            }
            errors {
              message
              field
            }
          }
        }
      `

      const response = await this.graphql.mutation<{
        updateAccount: {
          account: Account
          errors?: Array<{ message: string; field?: string }>
        }
      }>(UPDATE_ACCOUNT, {
        id,
        displayName: updates.displayName,
        isHidden: updates.isHidden,
        includeInNetWorth: updates.includeInNetWorth,
        currentBalance: updates.currentBalance
      })

      if (response.updateAccount.errors && response.updateAccount.errors.length > 0) {
        const error = response.updateAccount.errors[0]
        throw new Error(`Failed to update account: ${error.message}`)
      }

      return response.updateAccount.account
    } catch (error) {
      logger.error(`Failed to update account ${id}`, error)
      throw error
    }
  }

  async deleteAccount(id: string): Promise<boolean> {
    validateAccountId(id)
    logger.debug(`Deleting account: ${id}`)

    try {
      const DELETE_ACCOUNT = `
        mutation DeleteAccount($id: ID!) {
          deleteAccount(id: $id) {
            success
            errors {
              message
            }
          }
        }
      `

      const response = await this.graphql.mutation<{
        deleteAccount: {
          success: boolean
          errors?: Array<{ message: string }>
        }
      }>(DELETE_ACCOUNT, { id })

      if (response.deleteAccount.errors && response.deleteAccount.errors.length > 0) {
        const error = response.deleteAccount.errors[0]
        throw new Error(`Failed to delete account: ${error.message}`)
      }

      return response.deleteAccount.success
    } catch (error) {
      logger.error(`Failed to delete account ${id}`, error)
      throw error
    }
  }

  async requestRefresh(accountIds?: string[]): Promise<boolean> {
    logger.debug('Requesting account refresh', { accountIds })

    try {
      const REQUEST_REFRESH = `
        mutation RequestAccountsRefresh($accountIds: [ID!]) {
          requestAccountsRefresh(accountIds: $accountIds) {
            success
            refreshId
            errors {
              message
            }
          }
        }
      `

      const response = await this.graphql.mutation<{
        requestAccountsRefresh: {
          success: boolean
          refreshId?: string
          errors?: Array<{ message: string }>
        }
      }>(REQUEST_REFRESH, { accountIds })

      if (response.requestAccountsRefresh.errors && response.requestAccountsRefresh.errors.length > 0) {
        const error = response.requestAccountsRefresh.errors[0]
        throw new Error(`Failed to request refresh: ${error.message}`)
      }

      return response.requestAccountsRefresh.success
    } catch (error) {
      logger.error('Failed to request account refresh', error)
      throw error
    }
  }

  async isRefreshComplete(refreshId?: string): Promise<boolean> {
    logger.debug('Checking refresh status', { refreshId })

    try {
      const CHECK_REFRESH = `
        query CheckAccountsRefresh($refreshId: String) {
          accountsRefreshStatus(refreshId: $refreshId) {
            isComplete
            progress
            errors {
              message
            }
          }
        }
      `

      const response = await this.graphql.query<{
        accountsRefreshStatus: {
          isComplete: boolean
          progress?: number
          errors?: Array<{ message: string }>
        }
      }>(CHECK_REFRESH, { refreshId }, { cache: false })

      return response.accountsRefreshStatus.isComplete
    } catch (error) {
      logger.error('Failed to check refresh status', error)
      return false
    }
  }
}