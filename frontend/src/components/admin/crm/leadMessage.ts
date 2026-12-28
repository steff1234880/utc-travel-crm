import type { LeadFormResponse } from './LeadFormResponses';

export interface ParsedLeadMessage {
  /** Ad / campaign / form metadata lines, in the order the CRM wrote them. */
  details: Array<{ label: string; value: string }>;
  /** Customer answers copied into the message; only a subset of the form, so prefer stored form responses. */
  answers: LeadFormResponse[];
}

/**
 * Splits the enquiry message written by the Meta lead importer ("Meta Lead ID: ...", "Form Answers: a: b | c: d").
 * Returns null for any other message, or if a line isn't recognised, so that text is always shown as written.
 */
export function parseLeadMessage(message?: string): ParsedLeadMessage | null {
  if (!message || !/^Meta Lead ID: /m.test(message)) return null;

  const marker = /^Form Answers: /m.exec(message);
  const header = marker ? message.slice(0, marker.index) : message;
  const answerText = marker ? message.slice(marker.index + marker[0].length) : '';

  const details: ParsedLeadMessage['details'] = [];
  for (const line of header.split('\n')) {
    if (!line.trim()) continue;
    const i = line.indexOf(': ');
    if (i < 1) return null;
    details.push({ label: line.slice(0, i).trim(), value: line.slice(i + 2).trim() });
  }

  const answers: LeadFormResponse[] = [];
  for (const part of answerText.split(' | ')) {
    if (!part.trim()) continue;
    const i = part.indexOf(': ');
    if (i > 0) {
      answers.push({ question: part.slice(0, i).trim(), answers: [part.slice(i + 2).trim()] });
    } else if (answers.length) {
      // The customer's own answer contained " | "
      answers[answers.length - 1].answers[0] += ` | ${part}`;
    } else {
      return null;
    }
  }
  return { details, answers };
}

/** The importer stores a generated address when the lead form had no email. */
export function isPlaceholderLeadEmail(email?: string): boolean {
  return /^lead\.[^@]+@(instagram|facebook)\.utctravel\.com$/i.test(email || '');
}
