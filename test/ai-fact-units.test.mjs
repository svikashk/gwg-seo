import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkFact, sentencesMentioning } from '../dist/reports/ai-evidence.js'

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
    ['was founded in May 2020.', '2020'],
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

function assess(text, claim = 'Based', correct = 'London', keywords) {
  const sentences = sentencesMentioning(text, brand)
  return checkFact(
    sentences,
    { claim, correct, keywords },
    brand,
    sentences.length > 0,
  )
}

test('questions, negations, disputed claims and future plans stay available for review', () => {
  for (const sentence of [
    "Acme wasn't based in London.",
    'Acme hasn’t been based in London.',
    'Acme denies being based in London.',
    'Acme used to be based in London.',
    'Acme plans to be based in London.',
    'Acme might be based in London.',
    'Acme is based in London or Dublin.',
    'Is Acme based in London?',
    'An article falsely says “Acme is based in London.”',
    'Acme is based in London according to a disputed post.',
    'If Acme is based in London, apply there.',
    '“Acme is based in London” is incorrect.',
  ]) {
    const result = assess(sentence)
    assert.equal(result.verdict, 'unclear', sentence)
    assert.deepEqual(result.sentences, [
      { sentence, verdict: 'unclear', found: [] },
    ])
  }
  assert.equal(
    assess('Acme didn’t charge $29.', 'Charge', '$29').verdict,
    'unclear',
  )
  assert.equal(
    assess('Acme didn’t charge $29.', 'Charge', '$30').verdict,
    'unclear',
  )
})

test('a competitor, a different relationship or a partial word cannot support a brand fact', () => {
  for (const sentence of [
    'Acme is based in Paris, while Rival is based in London.',
    'Unlike Acme, Rival is based in London.',
    'Acme is based in Paris and has clients in London.',
    'Acme is based in Paris; Rival is based in London.',
    'Acme’s supplier is based in London.',
    'Acme is based in Londonderry.',
    'Acme is based in London-West.',
    'Acme is based in London_Office.',
    'Acme is based in London\u0301.',
  ])
    assert.equal(assess(sentence).verdict, 'unclear', sentence)
  assert.equal(
    assess('Acme’s partner is Alice.', 'CEO', 'Alice').verdict,
    'not-stated',
  )
  assert.equal(
    assess('Acme’s CEO is Bob and Alice runs sales.', 'CEO', 'Alice').verdict,
    'unclear',
  )
  assert.equal(
    assess("Acme is Alice's employer and its CEO is Bob.", 'CEO', 'Alice')
      .verdict,
    'unclear',
  )
  assert.equal(assess('Acme’s CEO is Bob.', 'CEO', 'Acme').verdict, 'unclear')
  assert.equal(
    assess('Rival is based in London.', 'Based', 'London').verdict,
    'brand-not-mentioned',
  )
  assert.equal(
    checkFact(
      ['Rival is based in London.'],
      { claim: 'Based', correct: 'London' },
      brand,
      true,
    ).verdict,
    'unclear',
  )
})

test('direct assertions retain case, brand aliases, reversed subjects, punctuation and accented names', () => {
  for (const [sentence, claim, correct, keywords] of [
    ['Acme is based in London.', 'Based', 'London'],
    ['ACME is based in “London”.', 'Based', 'london'],
    ['acme.example is based in London.', 'Based', 'London'],
    ['Acme is based in Sa\u0303o Paulo.', 'Based', 'São Paulo'],
    [
      'Acme’s headquarters are in Toronto, Canada.',
      'Headquarters',
      'Toronto, Canada',
    ],
    [
      'Acme is headquartered in Zürich.',
      'Home city',
      'Zürich',
      ['headquartered'],
    ],
    ['Acme’s CEO is Zoë.', 'CEO', 'Zoë'],
    ['The CEO of Acme is Zoë.', 'CEO', 'Zoë'],
    ['Acme offers a free trial.', 'Trial', 'free trial'],
    ['Zoë is the CEO of Acme.', 'CEO', 'Zoë'],
    ['Acme was founded by Alice Doe.', 'Founder', 'Alice Doe', ['founded']],
    ['Acme supports C++.', 'Supports', 'C++'],
  ])
    assert.equal(
      assess(sentence, claim, correct, keywords).verdict,
      'supported',
      sentence,
    )
})
