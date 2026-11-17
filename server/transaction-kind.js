// Explicit bank refund labels only. A positive deposit is not necessarily revenue.
export const isRefund = (t) => t.amount > 0 && /^(?:card purchase return(?: |$)|reversal:|refund(?:[ :]|$))/i.test((t.description || '').trim());

// Used for report totals and their drill-down so the same rows appear in both.
export const refundSql = (alias = 't', amount = `${alias}.amount`) => `(${amount} > 0 AND (lower(trim(${alias}.description)) LIKE 'card purchase return %' OR lower(trim(${alias}.description)) = 'card purchase return' OR lower(trim(${alias}.description)) LIKE 'reversal:%' OR lower(trim(${alias}.description)) = 'refund' OR lower(trim(${alias}.description)) LIKE 'refund %' OR lower(trim(${alias}.description)) LIKE 'refund:%'))`;
