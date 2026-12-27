export interface LeadFormResponse {
  question: string;
  answers: string[];
}

const LEAD_AD_SOURCES = ['Facebook Lead Ad', 'Instagram Lead Ad'];

/** Meta sends questions as keys ("when_do_you_want_to_travel?"); only the label is made readable, never the answer. */
function questionLabel(question: string): string {
  const text = question.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export default function LeadFormResponses({ source, responses = [] }: { source: string; responses?: LeadFormResponse[] }) {
  if (responses.length === 0 && !LEAD_AD_SOURCES.includes(source)) return null;

  return (
    <div>
      <h3 className="text-lg font-bold text-slate-900 mb-4 border-b border-slate-100 pb-2">Facebook / Instagram Form Responses</h3>
      {responses.length === 0 ? (
        <p className="text-sm text-slate-500">The original form responses were not stored for this lead.</p>
      ) : (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {responses.map((r, i) => (
            <div key={`${i}-${r.question}`} className="min-w-0">
              <dt className="text-xs text-slate-500 font-medium break-words">{questionLabel(r.question)}</dt>
              <dd className="font-medium text-slate-900 whitespace-pre-wrap break-words mt-0.5">
                {r.answers.length ? r.answers.join(', ') : 'Not answered'}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
