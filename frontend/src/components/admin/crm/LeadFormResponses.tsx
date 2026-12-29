import { ClipboardList } from 'lucide-react';

export interface LeadFormResponse {
  question: string;
  answers: string[];
}

export const LEAD_AD_SOURCES = ['Facebook Lead Ad', 'Instagram Lead Ad'];

/** Meta sends questions as keys ("when_do_you_want_to_travel?"); only the label is made readable, never the answer. */
function questionLabel(question: string): string {
  const text = question.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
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
              <dd className="text-sm font-semibold text-slate-900 whitespace-pre-wrap break-words mt-1">{r.answers.join(', ')}</dd>
            </div>
          ))}
        </dl>
      ) : savedAnswers ? (
        <p className="p-5 sm:p-6 text-sm font-medium text-slate-900 whitespace-pre-wrap break-words">{savedAnswers}</p>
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
