/**
 * Rendering of the "Facebook / Instagram Form Responses" section in Enquiry Details.
 *   cd frontend && ../backend/node_modules/.bin/tsx tests/leadFormResponses.test.ts
 */
import assert from 'node:assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import LeadFormResponses, { formatAnswer, type LeadFormResponse } from '../src/components/admin/crm/LeadFormResponses';

const render = (source: string, responses?: LeadFormResponse[], message?: string) =>
  renderToStaticMarkup(createElement(LeadFormResponses, { source, responses, message }));

const html = render('Instagram Lead Ad', [
  { question: 'when_do_you_want_to_travel?', answers: ['next_month'] },
  { question: 'places', answers: ['Munnar', 'Kochi'] },
  { question: 'budget', answers: [] },
  { question: 'notes', answers: ['<script>alert(1)</script>'] },
]);
assert.ok(html.includes('Facebook / Instagram Form Responses'));
assert.ok(html.includes('When do you want to travel?'), 'question is readable');
assert.ok(html.includes('Next month') && !html.includes('next_month'), 'answer is readable');
assert.ok(html.includes('Munnar, Kochi'), 'all selected options are shown');
assert.ok(!html.includes('Budget'), 'questions the customer left blank are not shown');
assert.ok(!html.includes('<script>'), 'answers are escaped');
assert.strictEqual(html.match(/<dt/g)?.length, 3, 'every answered question is shown');

const none = render('Facebook Lead Ad', []);
assert.ok(none.includes('were not stored for this lead'), 'missing answers are stated, not invented');

const older = render('Facebook Lead Ad', [], 'Platform: Facebook\nCampaign: Summer\nForm Answers: travel_month: May');
assert.ok(older.includes('travel_month: May'), 'older leads show the answers saved with the enquiry');
const olderKeys = render('Facebook Lead Ad', [], 'Form Answers: travel_when: within_a_month | message: Hello');
assert.ok(olderKeys.includes('travel_when: Within a month | message: Hello'), 'answers saved with older leads are readable');
assert.ok(!older.includes('Summer'), 'campaign metadata is not shown as an answer');

assert.strictEqual(render('WEBSITE', []), '', 'hidden for other enquiries');
assert.strictEqual(render('WhatsApp Enquiry'), '');

const cases: [string, string, string][] = [
  ['when', 'within_a_month', 'Within a month'],
  ['budget', '1lakh_and_below', '1 Lakh and Below'],
  ['budget', '₹50,000_-_₹1,00,000', '₹50,000 - ₹1,00,000'],
  ['budget', '1lakh_to_2lakh', '1 Lakh to 2 Lakh'],
  ['number_of_travellers', '2_adults', '2 Adults'],
  ['date', '15th_january', '15th January'],
  ['trip', 'honeymoon', 'Honeymoon'],
  ['contact_by_phone_or_email?', 'phone_call', 'Phone call'],
  ['notes', 'Call me after 6pm', 'Call me after 6pm'],
  // unchanged
  ['phone_number', '+919876543210', '+919876543210'],
  ['contact', '+919876543210', '+919876543210'],
  ['email', 'john_doe@example.com', 'john_doe@example.com'],
  ['contact', 'john_doe@example.com', 'john_doe@example.com'],
  ['instagram_username', 'john_doe', 'john_doe'],
  ['full_name', 'john', 'john'],
  ['booking_id', 'ab_12', 'ab_12'],
  ['reference', 'UTC_2026_001', 'UTC_2026_001'],
  ['site', 'https://a.com/x_y', 'https://a.com/x_y'],
  ['date', '2027-02-10', '2027-02-10'],
];
for (const [question, answer, expected] of cases) assert.strictEqual(formatAnswer(question, answer), expected);

console.log('LeadFormResponses rendering: all checks passed');
