/**
 * Unit tests for transaction rules CRUD operations
 * Tests GraphQL mutation structure, type definitions, and API interface
 */

import { TransactionsAPIImpl } from '../api/transactions/TransactionsAPI'
import type {
  TransactionRuleV2,
  CreateTransactionRuleInput,
  UpdateTransactionRuleInput,
  MerchantCriterionInput,
  AmountCriteriaFieldV2Input,
  SplitTransactionsActionInput,
} from '../types'

// Mock GraphQL client
const mockQuery = jest.fn()
const mockMutation = jest.fn()
const mockGraphQL = {
  query: mockQuery,
  mutation: mockMutation,
} as any

describe('TransactionRules API', () => {
  let api: TransactionsAPIImpl

  beforeEach(() => {
    api = new TransactionsAPIImpl(mockGraphQL)
    jest.clearAllMocks()
  })

  describe('getTransactionRules', () => {
    it('should return transaction rules array', async () => {
      const mockRules: Partial<TransactionRuleV2>[] = [
        {
          id: '123',
          order: 0,
          merchantCriteria: [{ operator: 'contains', value: 'amazon' }],
          setCategoryAction: { id: '456', name: 'Shopping', icon: 'cart' },
          sendNotificationAction: false,
          setHideFromReportsAction: false,
          merchantCriteriaUseOriginalStatement: false,
          originalStatementCriteria: null,
          merchantNameCriteria: null,
          amountCriteria: null,
          categoryIds: null,
          accountIds: null,
          categories: null,
          accounts: null,
          criteriaOwnerIsJoint: false,
          criteriaOwnerUserIds: null,
          criteriaOwnerUsers: null,
          criteriaBusinessEntityIds: null,
          criteriaBusinessEntityIsUnassigned: false,
          setMerchantAction: null,
          addTagsAction: null,
          linkGoalAction: null,
          linkSavingsGoalAction: null,
          needsReviewByUserAction: null,
          unassignNeedsReviewByUserAction: false,
          reviewStatusAction: null,
          actionSetOwnerIsJoint: false,
          actionSetOwner: null,
          actionSetBusinessEntity: null,
          splitTransactionsAction: null,
          recentApplicationCount: 5,
          lastAppliedAt: '2026-02-28',
        },
      ]

      mockQuery.mockResolvedValue({ transactionRules: mockRules })

      const result = await api.getTransactionRules()
      expect(result).toEqual(mockRules)
      expect(mockQuery).toHaveBeenCalledTimes(1)

      // Verify the query contains the TransactionRuleFields fragment
      const queryArg = mockQuery.mock.calls[0][0]
      expect(queryArg).toContain('transactionRules')
      expect(queryArg).toContain('TransactionRuleFields')
      expect(queryArg).toContain('merchantCriteria')
      expect(queryArg).toContain('setCategoryAction')
      expect(queryArg).toContain('splitTransactionsAction')
    })

    it('should query with correct GraphQL fragment structure', async () => {
      mockQuery.mockResolvedValue({ transactionRules: [] })

      await api.getTransactionRules()

      const query = mockQuery.mock.calls[0][0]
      // Verify fragment fields
      expect(query).toContain('merchantCriteriaUseOriginalStatement')
      expect(query).toContain('originalStatementCriteria')
      expect(query).toContain('amountCriteria')
      expect(query).toContain('criteriaOwnerIsJoint')
      expect(query).toContain('criteriaBusinessEntityIsUnassigned')
      expect(query).toContain('setMerchantAction')
      expect(query).toContain('addTagsAction')
      expect(query).toContain('linkGoalAction')
      expect(query).toContain('linkSavingsGoalAction')
      expect(query).toContain('needsReviewByUserAction')
      expect(query).toContain('unassignNeedsReviewByUserAction')
      expect(query).toContain('sendNotificationAction')
      expect(query).toContain('setHideFromReportsAction')
      expect(query).toContain('reviewStatusAction')
      expect(query).toContain('actionSetOwner')
      expect(query).toContain('actionSetBusinessEntity')
      expect(query).toContain('recentApplicationCount')
      expect(query).toContain('lastAppliedAt')
    })
  })

  describe('createTransactionRule', () => {
    const mockCreatedRule: Partial<TransactionRuleV2> = {
      id: '789',
      order: 5,
      merchantCriteria: [{ operator: 'contains', value: 'test' }],
      sendNotificationAction: true,
      setHideFromReportsAction: false,
      merchantCriteriaUseOriginalStatement: false,
      originalStatementCriteria: null,
      merchantNameCriteria: null,
      amountCriteria: null,
      categoryIds: null,
      accountIds: null,
      categories: null,
      accounts: null,
      criteriaOwnerIsJoint: false,
      criteriaOwnerUserIds: null,
      criteriaOwnerUsers: null,
      criteriaBusinessEntityIds: null,
      criteriaBusinessEntityIsUnassigned: false,
      setCategoryAction: null,
      setMerchantAction: null,
      addTagsAction: null,
      linkGoalAction: null,
      linkSavingsGoalAction: null,
      needsReviewByUserAction: null,
      unassignNeedsReviewByUserAction: false,
      reviewStatusAction: null,
      actionSetOwnerIsJoint: false,
      actionSetOwner: null,
      actionSetBusinessEntity: null,
      splitTransactionsAction: null,
      recentApplicationCount: 0,
      lastAppliedAt: null,
    }

    it('should create a rule with merchant criteria', async () => {
      mockMutation.mockResolvedValue({
        createTransactionRuleV2: {
          transactionRule: mockCreatedRule,
          errors: null,
        },
      })

      const input: CreateTransactionRuleInput = {
        merchantCriteria: [{ operator: 'contains', value: 'test' }],
        sendNotificationAction: true,
      }

      const result = await api.createTransactionRule(input)
      expect(result.id).toBe('789')
      expect(result.merchantCriteria).toEqual([{ operator: 'contains', value: 'test' }])
      expect(result.sendNotificationAction).toBe(true)
    })

    it('should send correct mutation with input variable', async () => {
      mockMutation.mockResolvedValue({
        createTransactionRuleV2: { transactionRule: mockCreatedRule, errors: null },
      })

      const input: CreateTransactionRuleInput = {
        merchantCriteria: [{ operator: 'eq', value: 'amazon' }],
        setCategoryAction: 'cat-123',
        applyToExistingTransactions: true,
      }

      await api.createTransactionRule(input)

      const [mutation, variables] = mockMutation.mock.calls[0]
      expect(mutation).toContain('createTransactionRuleV2')
      expect(mutation).toContain('CreateTransactionRuleInput!')
      expect(mutation).toContain('transactionRule')
      expect(variables).toEqual({ input })
    })

    it('should throw on API errors', async () => {
      mockMutation.mockResolvedValue({
        createTransactionRuleV2: {
          transactionRule: null,
          errors: [{ message: 'Invalid criteria' }],
        },
      })

      await expect(
        api.createTransactionRule({ sendNotificationAction: true })
      ).rejects.toThrow('Create transaction rule failed')
    })
  })

  describe('updateTransactionRule', () => {
    it('should update a rule by ID', async () => {
      const mockUpdated: Partial<TransactionRuleV2> = {
        id: '789',
        order: 5,
        merchantCriteria: [{ operator: 'contains', value: 'updated' }],
        reviewStatusAction: 'reviewed',
        sendNotificationAction: true,
        setHideFromReportsAction: false,
        merchantCriteriaUseOriginalStatement: false,
        originalStatementCriteria: null,
        merchantNameCriteria: null,
        amountCriteria: null,
        categoryIds: null,
        accountIds: null,
        categories: null,
        accounts: null,
        criteriaOwnerIsJoint: false,
        criteriaOwnerUserIds: null,
        criteriaOwnerUsers: null,
        criteriaBusinessEntityIds: null,
        criteriaBusinessEntityIsUnassigned: false,
        setCategoryAction: null,
        setMerchantAction: null,
        addTagsAction: null,
        linkGoalAction: null,
        linkSavingsGoalAction: null,
        needsReviewByUserAction: null,
        unassignNeedsReviewByUserAction: false,
        actionSetOwnerIsJoint: false,
        actionSetOwner: null,
        actionSetBusinessEntity: null,
        splitTransactionsAction: null,
        recentApplicationCount: 0,
        lastAppliedAt: null,
      }

      mockMutation.mockResolvedValue({
        updateTransactionRuleV2: { transactionRule: mockUpdated, errors: null },
      })

      const input: UpdateTransactionRuleInput = {
        id: '789',
        merchantCriteria: [{ operator: 'contains', value: 'updated' }],
        reviewStatusAction: 'reviewed',
      }

      const result = await api.updateTransactionRule(input)
      expect(result.id).toBe('789')
      expect(result.reviewStatusAction).toBe('reviewed')

      const [mutation, variables] = mockMutation.mock.calls[0]
      expect(mutation).toContain('updateTransactionRuleV2')
      expect(mutation).toContain('UpdateTransactionRuleInput!')
      expect(variables).toEqual({ input })
    })

    it('should throw on API errors', async () => {
      mockMutation.mockResolvedValue({
        updateTransactionRuleV2: {
          transactionRule: null,
          errors: [{ message: 'Rule not found' }],
        },
      })

      await expect(
        api.updateTransactionRule({ id: 'nonexistent', sendNotificationAction: false })
      ).rejects.toThrow('Update transaction rule failed')
    })
  })

  describe('deleteTransactionRule', () => {
    it('should delete a rule by ID', async () => {
      mockMutation.mockResolvedValue({
        deleteTransactionRule: { deleted: false },
      })

      const result = await api.deleteTransactionRule('789')
      expect(result).toBe(true) // returns true on success regardless of API deleted field

      const [mutation, variables] = mockMutation.mock.calls[0]
      expect(mutation).toContain('deleteTransactionRule')
      expect(variables).toEqual({ id: '789' })
    })
  })

  describe('updateTransactionRuleOrder', () => {
    it('should reorder a rule and return all rules', async () => {
      const mockRules = [
        { id: '1', order: 0 },
        { id: '2', order: 1 },
        { id: '3', order: 2 },
      ]

      mockMutation.mockResolvedValue({
        updateTransactionRuleOrderV2: { transactionRules: mockRules },
      })

      const result = await api.updateTransactionRuleOrder('2', 0)
      expect(result).toHaveLength(3)
      expect(result[0]).toEqual({ id: '1', order: 0 })

      const [mutation, variables] = mockMutation.mock.calls[0]
      expect(mutation).toContain('updateTransactionRuleOrderV2')
      expect(variables).toEqual({ id: '2', order: 0 })
    })
  })

  describe('deleteAllTransactionRules', () => {
    it('should delete all rules', async () => {
      mockMutation.mockResolvedValue({
        deleteAllTransactionRules: { deleted: false },
      })

      const result = await api.deleteAllTransactionRules()
      expect(result).toBe(true)
      expect(mockMutation).toHaveBeenCalledTimes(1)

      const mutation = mockMutation.mock.calls[0][0]
      expect(mutation).toContain('deleteAllTransactionRules')
    })
  })
})

describe('Transaction Rule Types', () => {
  it('CreateTransactionRuleInput should accept all criteria fields', () => {
    const input: CreateTransactionRuleInput = {
      merchantCriteria: [{ operator: 'contains', value: 'test' }],
      merchantNameCriteria: [{ operator: 'eq', value: 'exact' }],
      originalStatementCriteria: [{ operator: 'contains', value: 'stmt' }],
      merchantCriteriaUseOriginalStatement: true,
      amountCriteria: { isExpense: true, operator: 'gt', value: 100 },
      categoryIds: ['cat-1'],
      accountIds: ['acc-1'],
      criteriaOwnerIsJoint: false,
      criteriaOwnerUserIds: ['user-1'],
      criteriaBusinessEntityIds: ['ent-1'],
      criteriaBusinessEntityIsUnassigned: false,
    }
    expect(input.merchantCriteria).toHaveLength(1)
    expect(input.amountCriteria?.operator).toBe('gt')
  })

  it('CreateTransactionRuleInput should accept all action fields', () => {
    const input: CreateTransactionRuleInput = {
      setCategoryAction: 'cat-1',
      setMerchantAction: 'Amazon',
      addTagsAction: ['tag-1', 'tag-2'],
      linkGoalAction: 'goal-1',
      linkSavingsGoalAction: 'savings-1',
      needsReviewByUserAction: 'user-1',
      sendNotificationAction: true,
      setHideFromReportsAction: true,
      reviewStatusAction: 'reviewed',
      actionSetOwner: 'user-1',
      actionSetOwnerIsJoint: true,
      actionSetBusinessEntity: 'ent-1',
      applyToExistingTransactions: true,
    }
    expect(input.sendNotificationAction).toBe(true)
    expect(input.reviewStatusAction).toBe('reviewed')
  })

  it('CreateTransactionRuleInput should accept split transactions action', () => {
    const input: CreateTransactionRuleInput = {
      splitTransactionsAction: {
        amountType: 'PERCENTAGE',
        splitsInfo: [
          { amount: 50, categoryId: 'cat-1' },
          { amount: 50, categoryId: 'cat-2', hideFromReports: true },
        ],
      },
    }
    expect(input.splitTransactionsAction?.splitsInfo).toHaveLength(2)
  })

  it('UpdateTransactionRuleInput requires id', () => {
    const input: UpdateTransactionRuleInput = {
      id: 'rule-123',
      merchantCriteria: [{ operator: 'contains', value: 'updated' }],
    }
    expect(input.id).toBe('rule-123')
  })

  it('MerchantCriterionInput has operator and value', () => {
    const criterion: MerchantCriterionInput = {
      operator: 'contains',
      value: 'test',
    }
    expect(criterion.operator).toBe('contains')
    expect(criterion.value).toBe('test')
  })

  it('AmountCriteriaFieldV2Input supports between with valueRange', () => {
    const criteria: AmountCriteriaFieldV2Input = {
      isExpense: true,
      operator: 'between',
      valueRange: { lower: 10, upper: 100 },
    }
    expect(criteria.operator).toBe('between')
    expect(criteria.valueRange?.lower).toBe(10)
    expect(criteria.valueRange?.upper).toBe(100)
  })

  it('SplitTransactionsActionInput has amountType and splitsInfo', () => {
    const action: SplitTransactionsActionInput = {
      amountType: 'AMOUNT',
      splitsInfo: [
        {
          amount: 25.00,
          categoryId: 'cat-1',
          merchantName: 'Store A',
          tags: ['tag-1'],
          hideFromReports: false,
          reviewStatus: 'reviewed',
        },
      ],
    }
    expect(action.amountType).toBe('AMOUNT')
    expect(action.splitsInfo[0].amount).toBe(25.00)
  })
})
