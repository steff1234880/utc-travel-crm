/**
 * Rendering of the "Facebook / Instagram Form Responses" section in Enquiry Details.
 *   cd frontend && ../backend/node_modules/.bin/tsx tests/leadFormResponses.test.ts
 */
import assert from 'node:assert';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import LeadFormResponses, { type LeadFormResponse } from '../src/components/admin/crm/LeadFormResponses';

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
assert.ok(html.includes('next_month'), 'answer is shown exactly as submitted');
assert.ok(html.includes('Munnar, Kochi'), 'all selected options are shown');
assert.ok(!html.includes('Budget'), 'questions the customer left blank are not shown');
assert.ok(!html.includes('<script>'), 'answers are escaped');
assert.strictEqual(html.match(/<dt/g)?.length, 3, 'every answered question is shown');

const none = render('Facebook Lead Ad', []);
assert.ok(none.includes('were not stored for this lead'), 'missing answers are stated, not invented');

const older = render('Facebook Lead Ad', [], 'Platform: Facebook\nCampaign: Summer\nForm Answers: travel_month: May');
assert.ok(older.includes('travel_month: May'), 'older leads show the answers saved with the enquiry');
assert.ok(!older.includes('Summer'), 'campaign metadata is not shown as an answer');

assert.strictEqual(render('WEBSITE', []), '', 'hidden for other enquiries');
assert.strictEqual(render('WhatsApp Enquiry'), '');

console.log('LeadFormResponses rendering: all checks passed');
