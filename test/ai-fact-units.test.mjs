import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkFact } from '../dist/reports/ai-evidence.js'

const brand = { name: 'Acme', domain: 'acme.example' }
function compare(answer, correct, claim = 'Acme') {
  return checkFact(
    [`Acme ${answer}`],
    { claim, correct, keywords: ['Acme'] },
    brand,
    true,
  )
}
test('a matching number is inconclusive across currencies, units and billing periods', () => {
  for (const [sentence, correct] of [
    ['costs $29 CAD per month.', '$29 USD per month'],
    ['costs 29 Canadian dollars.', '29 US dollars'],
    ['costs $29.', '29 USD'],
    ['costs €29.', '£29'],
    ['costs $29 per month.', '$29 per year'],
    ['costs $29/user/month.', '$29/month'],
    ['costs $29 monthly, billed annually.', '$29/mo'],
    ['billed $29 once.', '$29 weekly'],
    ['has 150 people.', '150%'],
    ['has 150 customers.', '150 employees'],
    ['offers a 3 month trial.', '3 years'],
    ['uses 8 GB.', '8 MB'],
    ['recorded 29 basis points.', '29 percent'],
    ['waited 30 milliseconds.', '30 seconds'],
    ['charges $29 and $89 for its plans.', '$29'],
    ['has more than 120 users.', '120 users'],
    ['has no London office.', 'London'],
    ['lost -29%.', '29%'],
    ['charges €2,50.', '€250'],
    ['served 2024 customers.', '2024'],
  ])
    assert.equal(
      compare(sentence, correct).verdict,
      'unclear',
      `${sentence} vs ${correct}`,
    )
})
test('equivalent scales and explicit currencies can support a match, unequal quantities contradict', () => {
  for (const [sentence, correct] of [
    ['charges CAD 29 per month.', 'CA$29/mo'],
    ['charges $29 per year.', '$29 annually'],
    ['costs $29.', '$29'],
    ['charges €12.50.', '12.5 EUR'],
    ['raised $10 million.', '$10,000,000'],
    ['raised $1.5B.', '$1,500 million'],
    ['grew by 29 percent.', '29%'],
    ['has 1.2k users.', '1,200 users'],
    ['was founded in 2020.', '2020'],
  ])
    assert.equal(
      compare(sentence, correct).verdict,
      'supported',
      `${sentence} vs ${correct}`,
    )
  assert.equal(
    compare('charges $29 per month.', '$29', 'Monthly pricing').verdict,
    'supported',
  )
  const mismatch = compare('raised $10 billion.', '$10 million')
  assert.equal(mismatch.verdict, 'contradicted')
  assert.deepEqual(mismatch.sentences[0].found, [10000000000])
  assert.equal(
    compare('has 9 employees.', '90 employees').verdict,
    'contradicted',
  )
})
