import { ClipboardList } from 'lucide-react';

export interface LeadFormResponse {
  question: string;
  answers: string[];
}

export const LEAD_AD_SOURCES = ['Facebook Lead Ad', 'Instagram Lead Ad'];

/** Meta sends questions as keys ("when_do_you_want_to_travel?"). */
function questionLabel(question: string): string {
  const text = question.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Questions asking for a name, handle, ID or link; their answers are always shown exactly as submitted. */
const VERBATIM_QUESTION = /user_?name|(^|_)(full|first|last)_name|^name$|handle|website|(^|[_\s])(id|url|link)([_\s?]|$)/i;
const SMALL_WORDS = /^(a|an|and|at|by|for|from|in|of|on|or|per|the|to|with)$/;

/**
 * Meta sends multiple-choice answers as keys too. Display only: "within_a_month" -> "Within a month",
 * "1lakh_and_below" -> "1 Lakh and Below". Emails, links, handles, codes and typed text keep their wording.
 */
export function formatAnswer(question: string, answer: string): string {
  if (VERBATIM_QUESTION.test(question) || /@|:\/\/|www\./i.test(answer)) return answer;
  if (/\s/.test(answer)) return answer.replace(/_+/g, ' ');
  if (/^(?=.*[A-Z])(?=.*\d)[A-Z\d_-]+$/.test(answer)) return answer;
  if (!answer.includes('_') && !/^([a-z]+|\d+[a-z]{2,})$/.test(answer)) return answer;

  const text = answer
    .replace(/_+/g, ' ')
    .replace(/(\d)(?!(?:st|nd|rd|th|am|pm)\b)([a-z]{2,})/gi, '$1 $2')
    .trim();
  // Amounts and ranges read as titles; other answers as sentences.
  if (!/^[^a-z]*\d/i.test(text)) return text.charAt(0).toUpperCase() + text.slice(1);
  return text.replace(/(^|[\s\-–/(])([a-z]+)/g, (_, before, word) =>
    before + (SMALL_WORDS.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)));
}

/** Older leads saved their answers as one line: "question: answer | question: answer". */
function formatSavedAnswers(saved: string): string {
  return saved
    .split(' | ')
    .map((part) => {
      const at = part.indexOf(': ');
      return at < 0 ? part : `${part.slice(0, at)}: ${formatAnswer(part.slice(0, at), part.slice(at + 2))}`;
    })
    .join(' | ');
}

interface Props {
  source: string;
  responses?: LeadFormResponse[];
  /** The enquiry's stored message; older leads kept their form answers only there, on a "Form Answers:" line. */
  message?: string;
}

export default function LeadFormResponses({ source, responses = [], message = '' }: Props) {
  const isLeadAd = LEAD_AD_SOURCES.includes(source);
  if (responses.length === 0 && !isLeadAd) return null;

  const answered = responses.filter((r) => r.answers.length > 0);
  const savedAnswers = isLeadAd && responses.length === 0 ? message.match(/^Form Answers: ([\s\S]+)$/m)?.[1] : undefined;

  return (
    <section className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
      <div className="px-5 sm:px-6 py-4 border-b border-slate-100">
        <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
          <ClipboardList className="w-4 h-4 text-blue-600 shrink-0" /> Facebook / Instagram Form Responses
        </h2>
      </div>
      {answered.length > 0 ? (
        <dl className="p-5 sm:p-6 grid grid-cols-1 sm:grid-cols-2 gap-3">
          {answered.map((r, i) => (
            <div key={`${i}-${r.question}`} className="min-w-0 bg-slate-50 border border-slate-100 rounded-xl px-4 py-3">
              <dt className="text-xs text-slate-500 font-medium break-words">{questionLabel(r.question)}</dt>
              <dd className="text-sm font-semibold text-slate-900 whitespace-pre-wrap break-words mt-1">{r.answers.map((a) => formatAnswer(r.question, a)).join(', ')}</dd>
            </div>
          ))}
        </dl>
      ) : savedAnswers ? (
        <p className="p-5 sm:p-6 text-sm font-medium text-slate-900 whitespace-pre-wrap break-words">{formatSavedAnswers(savedAnswers)}</p>
      ) : (
        <p className="p-5 sm:p-6 text-sm text-slate-500">
          {responses.length > 0
            ? 'The customer submitted this form without answering any questions.'
            : 'The original form responses were not stored for this lead.'}
        </p>
      )}
    </section>
  );
}
