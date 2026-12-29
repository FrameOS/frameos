import type { PostingRuleRegistry } from "../types";
import { aiUsageEventType, aiUsageRule } from "./ai-usage";
import {
  aiCreditEventTypes,
  aiCreditMovedRule,
  aiCreditPurchasedRule,
  aiCreditReturnedRule,
  aiPaymentReceivedRule,
  aiPaymentRefundedRule,
} from "./ai-credit";
import { manualJournalEventType, manualJournalRule } from "./manual-journal";
import {
  paymentFeeEventType,
  paymentFeeRule,
  paymentReceivedEventType,
  paymentReceivedRule,
  paymentRefundedEventType,
  paymentRefundedRule,
} from "./payment";
import {
  reclassificationEventType,
  reclassificationRule,
} from "./reclassification";
import { reversalEventType, reversalRule } from "./reversal";
import {
  subscriptionChargeEventType,
  subscriptionChargeRule,
  subscriptionRecognitionEventType,
  subscriptionRecognitionRule,
  subscriptionRefundEventType,
  subscriptionRefundRule,
} from "./subscription";

// Event type → the rule that knows what it means. Product code emits facts;
// this table is the whole of the translation into accounting, and adding a
// recipe (credit_purchase, psp_fee, subscription_charge) is adding a line
// here.
export const postingRules: PostingRuleRegistry = {
  [aiCreditEventTypes.moved]: aiCreditMovedRule,
  [aiCreditEventTypes.paid]: aiPaymentReceivedRule,
  [aiCreditEventTypes.paymentRefunded]: aiPaymentRefundedRule,
  [aiCreditEventTypes.purchased]: aiCreditPurchasedRule,
  [aiCreditEventTypes.returned]: aiCreditReturnedRule,
  [aiUsageEventType]: aiUsageRule,
  [manualJournalEventType]: manualJournalRule,
  [paymentFeeEventType]: paymentFeeRule,
  [paymentReceivedEventType]: paymentReceivedRule,
  [paymentRefundedEventType]: paymentRefundedRule,
  [reclassificationEventType]: reclassificationRule,
  [reversalEventType]: reversalRule,
  [subscriptionChargeEventType]: subscriptionChargeRule,
  [subscriptionRecognitionEventType]: subscriptionRecognitionRule,
  [subscriptionRefundEventType]: subscriptionRefundRule,
};

export { aiCreditEventTypes } from "./ai-credit";
export { aiUsageEventType, aiUsageRule } from "./ai-usage";
export { manualJournalEventType, manualJournalRule } from "./manual-journal";
export {
  paymentFeeEventType,
  paymentFeeRule,
  paymentReceivedEventType,
  paymentReceivedRule,
  paymentRefundedEventType,
  paymentRefundedRule,
} from "./payment";
export {
  reclassificationEventType,
  reclassificationRule,
} from "./reclassification";
export { reversalEventType, reversalRule } from "./reversal";
export {
  subscriptionChargeEventType,
  subscriptionChargeRule,
  subscriptionRecognitionEventType,
  subscriptionRecognitionRule,
  subscriptionRefundEventType,
  subscriptionRefundRule,
} from "./subscription";
