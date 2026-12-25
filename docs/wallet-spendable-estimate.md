# Wallet spendable estimate

The spendable estimator is isolated from signing and submission and performs exact integer stroop arithmetic. A native balance, base reserve, account entry/sponsorship counts, buying and selling liabilities, proposed payment and fee are all inputs.

Reproducible example:

```ts
estimateSpendableBalance({
  balanceStroops: "30000000",
  baseReserveStroops: "5000000",
  subentries: 1,
  sponsoring: 0,
  sponsored: 0,
  buyingLiabilitiesStroops: "1000000",
  sellingLiabilitiesStroops: "2000000",
  paymentStroops: "5000000",
  feeStroops: "100",
});
// available: true
// reserveStroops: 15000000
// spendableStroops: 13000000
// remainderStroops: 7999900 (13000000 - 5000000 - 100)
```

The example remainder is 1.3 XLM - 0.5 XLM - 0.0000100 XLM = 0.7999900 XLM (7,999,900 stroops). Reserve formula is `(2 + subentries + sponsoring - sponsored) × base reserve`, or 15,000,000 stroops here.
