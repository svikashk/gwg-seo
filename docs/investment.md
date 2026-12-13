# Which SEO budget survives a slower start?

A fictional team considered two six-month programs. Both counted a confirmed demo request as a lead. An organic session qualified only when the visitor completed that action. The team used the same definition and a single currency across the two alternatives. The following exercise needs no account, keys or private data.

## Run the comparison

Save the example as `plans.json`. Each rate is a percentage. For a real comparison, ask the owner which completed action should count. Check a successful submission, a failed submission and a refresh. Agree whether to count unique leads or repeat events. Use a rate calculated from the same population. If you have authorized GA4 access, [inspect event names](conversions.md) before choosing one. The model makes no account requests.

```json
{
  "currency": "USD",
  "months": 6,
  "conversion": "Confirmed demo request",
  "plans": [
    {"name":"Launch","visits":1000,"ramp":2,"visitToLead":2,"leadToOpp":25,"winRate":20,"dealSize":10000,"cycle":1,"monthlyCost":4000,"setupCost":6000,"margin":75},
    {"name":"Pilot","visits":400,"ramp":2,"visitToLead":2,"leadToOpp":25,"winRate":20,"dealSize":10000,"cycle":1,"monthlyCost":1500,"setupCost":1000,"margin":75}
  ]
}
```

```sh
gwg-seo reports describe reporting.investment
gwg-seo reports run reporting.investment --params-stdin < plans.json
gwg-seo reports run reporting.investment --params-stdin --format csv < plans.json
```

The CSV has one summary row per alternative. Set `includeMonthly` to true for the monthly series in JSON, Markdown or HTML. Use one to eight unique plan names. Never sum alternatives or compare two plans using different lead definitions. Keep client names, confidential amounts and identifying labels on the local server.

| Result in USD unless stated | Launch | Pilot |
| --- | ---: | ---: |
| Program cost | 30,000 | 10,000 |
| Expected first-year value of wins inside the window | 45,000 | 18,000 |
| Contribution after gross margin and costs | 3,750 | 3,500 |
| ROI | 12.5% | 35% |
| First month at break-even | 5 | 4 |
| Full-ramp monthly visits needed to break even | 889 | 297 |
| Contribution with 25% fewer visits | -4,687.50 | 125 |

Launch led on modeled contribution by 250. Pilot had a higher return per dollar and retained a small surplus when traffic fell short. The comparison can guide a traffic validation exercise. It cannot prove that either plan will deliver the visits or that SEO caused a sale.

The report lists all positive plans tied for the highest contribution in each scenario. It treats differences within floating-point arithmetic precision as ties. When every plan breaks even or loses money, that list stays empty. Review the actual gap between plans before acting. A narrow lead can disappear with one small input change.

Check the currency against the budget. The model checks the three-letter format only and applies no exchange rate. A false `breakEvenVisitsWithinInputLimits` means the theoretical target exceeds the one-trillion monthly visit cap or would push the pipeline above the safe numeric range. A true value says nothing about search demand. A null value means the model could not calculate a volume target.

## Reconcile the numbers

Launch reached half its traffic in month one and full traffic in month two. Visits multiplied by the two conversion rates yielded 2.5 opportunities followed by five per month. Weighted by the win rate and deal value, the first cohort contributed 5,000 in month two. Four more cohorts contributed 10,000 each by month six. Another expected 10,000 fell outside the horizon. No future wins enter the reported ROI. The model credits first-year value when a deal closes. Cash collection, churn and incremental lift require separate evidence.

Gross profit was 45,000 times 75%, or 33,750. Six months at 4,000 plus 6,000 in setup left 3,750. At 1,000 visits per month, the break-even volume was 1,000 times 30,000 divided by 33,750, rounded up to 889. Holding visits constant, a win rate of roughly 17.78% would break even. The recurring monthly ceiling was (33,750 minus 6,000) divided by six, or 4,625. The downside scales only visits. It gives no probability of the outcome.

A zero denominator returns null. A zero win rate can still leave a calculable required win rate. When the required rate exceeds 100%, changing win rate alone cannot close the gap. If no cohort matures by the deadline, extend the window only if that matches the decision. Output ROI and required win rate use fractions. A negative contribution is a loss. Check attribution separately with [CRM page investments](crm.md).

## Node and agents

```js
import { readFile } from 'node:fs/promises'
import { runReport, modelSeoInvestment } from '@getwickedgrowth/seo'
const input = JSON.parse(await readFile('plans.json', 'utf8'))
const result = await runReport('reporting.investment', input)
console.table(result.data.rows)
const { name, ...terms } = input.plans[0]
console.log(name, modelSeoInvestment({ ...terms, months: input.months }).breakEven)
```

The local MCP tool `seo_run` takes `id` and the same JSON as `params`. Use the browser calculator for one scenario. A hosted request transmits the inputs, so reserve it for approved non-sensitive scenarios.

> Use @getwickedgrowth/seo locally. Ask me which completed action counts, how to deduplicate it, what currency and window to use and which assumptions I can defend. Inspect reporting.investment. Run the supplied alternatives only when all required inputs are known. Compare contribution, payback, required traffic and a 25% traffic shortfall. Explain the first assumption to verify. Do not access accounts or commit spend.
