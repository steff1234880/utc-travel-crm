import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ShieldCheck, Mail, Phone, MessageCircle, MapPin } from 'lucide-react';
import api from '../../services/api';
import Navbar from '../../components/Navbar';
import Footer from '../../components/Footer';
import WhatsAppButton from '../../components/WhatsAppButton';

const COMPANY_NAME = 'Universal Travel Company (UTC)';
const LAST_UPDATED = '15 December 2026';
// Business number already published in the website settings; used if the settings API is unreachable.
const FALLBACK_PHONE = '9656109000';

const SECTIONS = [
  { id: 'who-we-are', title: '1. Who we are' },
  { id: 'information-we-collect', title: '2. Information we collect' },
  { id: 'lead-ads', title: '3. Facebook and Instagram Lead Ads' },
  { id: 'how-we-use', title: '4. How we use your information' },
  { id: 'sharing', title: '5. How we share your information' },
  { id: 'storage-security', title: '6. Storage and security' },
  { id: 'retention', title: '7. How long we keep your information' },
  { id: 'your-rights', title: '8. Your rights' },
  { id: 'data-deletion', title: '9. Data deletion requests' },
  { id: 'cookies', title: '10. Cookies and Meta Pixel' },
  { id: 'children', title: '11. Children' },
  { id: 'changes', title: '12. Changes to this policy' },
  { id: 'contact', title: '13. Contact us' },
];

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="scroll-mt-28 pt-10 first:pt-0">
      <h2 className="text-xl sm:text-2xl font-bold text-slate-900 mb-4">{title}</h2>
      <div className="space-y-4 text-slate-700 leading-relaxed">{children}</div>
    </section>
  );
}

function Bullets({ items }: { items: React.ReactNode[] }) {
  return (
    <ul className="list-disc pl-6 space-y-2 marker:text-indigo-400">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

export default function PrivacyPolicy() {
  useEffect(() => {
    document.title = 'Privacy Policy | Universal Travel Company';
  }, []);

  // Contact details come from the public website settings managed in the CRM, so they stay current.
  const { data: footer } = useQuery({
    queryKey: ['footer-settings'],
    queryFn: async () => {
      const res = await api.get('/settings/footer').catch(() => null);
      return res?.data?.data || null;
    },
  });
  const { data: home } = useQuery({
    queryKey: ['homepage-content'],
    queryFn: async () => {
      const res = await api.get('/settings/homepage').catch(() => null);
      return res?.data?.data || null;
    },
  });

  const email: string = footer?.supportEmail || home?.content?.supportEmail || '';
  const phone: string = footer?.supportPhone || home?.supportPhone || FALLBACK_PHONE;
  const whatsapp: string = footer?.whatsappNumber || home?.whatsappNumber || FALLBACK_PHONE;
  const address: string = footer?.address || '';
  const whatsappLink = whatsapp ? `https://wa.me/${whatsapp.replace(/\D/g, '').replace(/^(\d{10})$/, '91$1')}` : '';

  return (
    <div className="min-h-screen flex flex-col font-sans bg-slate-50 text-slate-900">
      <Navbar />
      <main className="flex-1 bg-slate-50 pt-28 pb-14 sm:pt-32 sm:pb-20">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8">
        <header className="max-w-3xl mb-10 sm:mb-14">
          <div className="inline-flex items-center gap-2 text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-full px-3 py-1 text-xs font-semibold mb-5">
            <ShieldCheck className="w-4 h-4" />
            Your privacy matters
          </div>
          <h1 className="text-3xl sm:text-4xl font-extrabold text-slate-900 mb-4">Privacy Policy</h1>
          <p className="text-lg text-slate-600">
            This policy explains what personal information {COMPANY_NAME} collects when you enquire with us — including
            through Facebook and Instagram Lead Ads — how we use it, who we share it with, how long we keep it, and how
            you can ask us to delete it.
          </p>
          <p className="text-sm text-slate-500 mt-4">Last updated: {LAST_UPDATED}</p>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-[240px_1fr] gap-10">
          <nav aria-label="Contents" className="hidden lg:block">
            <div className="sticky top-28 bg-white border border-slate-200 rounded-2xl p-5">
              <p className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-3">Contents</p>
              <ol className="space-y-2 text-sm">
                {SECTIONS.map((s) => (
                  <li key={s.id}>
                    <a href={`#${s.id}`} className="text-slate-600 hover:text-indigo-700">
                      {s.title.replace(/^\d+\.\s*/, '')}
                    </a>
                  </li>
                ))}
              </ol>
            </div>
          </nav>

          <article className="bg-white border border-slate-200 rounded-3xl shadow-sm p-6 sm:p-10 min-w-0">
            <Section id="who-we-are" title="1. Who we are">
              <p>
                {COMPANY_NAME} (“UTC”, “we”, “us”) is a travel company that plans and books holidays, tours and related
                travel services. We operate this website and a customer relationship management (CRM) system that our
                team uses to respond to travel enquiries. UTC is responsible for the personal information described in
                this policy.
              </p>
            </Section>

            <Section id="information-we-collect" title="2. Information we collect">
              <p>We only collect information that we need to respond to your enquiry and provide our travel services:</p>
              <Bullets
                items={[
                  <><strong>Contact details</strong> — your name, phone number, WhatsApp number, email address and city or country.</>,
                  <><strong>Travel requirements</strong> — destinations, travel dates, number of travellers, budget, preferences and any other details you choose to share.</>,
                  <><strong>Lead Ads information</strong> — the answers you submit in a Facebook or Instagram Instant Form (see section 3).</>,
                  <><strong>Communication records</strong> — messages you send us by WhatsApp, phone, email or our website contact form, and notes our team makes about your enquiry.</>,
                  <><strong>Booking information</strong> — if you book with us, details needed to complete the booking, such as traveller names and the payment status of your booking.</>,
                  <><strong>Website usage data</strong> — basic technical information such as pages visited and browser type, collected through cookies and the Meta Pixel (see section 10).</>,
                ]}
              />
              <p>We do not ask for or collect sensitive information such as health data, religious beliefs or financial account passwords through Lead Ads.</p>
            </Section>

            <Section id="lead-ads" title="3. Facebook and Instagram Lead Ads">
              <p>
                When you submit a Lead Ads Instant Form on Facebook or Instagram for one of our advertisements, Meta
                Platforms shares the information you entered in that form with us. With it we receive basic details about
                the advertisement — the form name, campaign, ad set and ad you responded to, the platform (Facebook or
                Instagram) and the time you submitted the form.
              </p>
              <Bullets
                items={[
                  'We receive only the fields shown to you in the form before you submitted it.',
                  'We use this information only to contact you about the travel enquiry you made, to prepare quotes and to provide the services you asked about.',
                  'Each enquiry is stored in our CRM and assigned to a member of our travel team, who will contact you.',
                  'We do not sell Lead Ads information, do not share it with data brokers or advertising networks, and do not use it to build profiles for unrelated purposes.',
                  'We process data received from Meta in line with the Meta Platform Terms and Developer Policies.',
                ]}
              />
              <p>
                You can also see and manage the information that Facebook and Instagram hold about you in your Meta account
                settings.
              </p>
            </Section>

            <Section id="how-we-use" title="4. How we use your information">
              <Bullets
                items={[
                  'To respond to your enquiry by phone, WhatsApp or email.',
                  'To prepare itineraries, quotations and travel recommendations.',
                  'To make and manage bookings, and to provide support before, during and after your trip.',
                  'To keep accurate records of our communication with you and avoid contacting you twice about the same enquiry.',
                  'To measure how well our advertising works, using aggregated information.',
                  'To meet our legal, tax and accounting obligations.',
                ]}
              />
              <p>
                We use your information on the basis of your consent when you submit an enquiry, to take steps you have
                asked for before entering into a booking, and to comply with the law. We will only send you promotional
                messages if you have agreed to receive them, and you can opt out at any time.
              </p>
            </Section>

            <Section id="sharing" title="5. How we share your information">
              <p>We do not sell or rent your personal information. We share it only when needed:</p>
              <Bullets
                items={[
                  <><strong>Our team</strong> — authorised UTC staff who handle your enquiry or booking.</>,
                  <><strong>Travel suppliers</strong> — hotels, airlines, transport and tour operators, only the details needed to make your booking, and only once you choose to book.</>,
                  <><strong>Service providers</strong> — companies that host our website and CRM, store our data and deliver our messages (such as cloud hosting, database and WhatsApp Business messaging providers). They act on our instructions and may not use your data for their own purposes.</>,
                  <><strong>Legal requirements</strong> — when we are required to by law, regulation, court order or a valid request from a government authority.</>,
                ]}
              />
            </Section>

            <Section id="storage-security" title="6. Storage and security">
              <Bullets
                items={[
                  'Your information is stored in our CRM on secure cloud servers.',
                  'All connections to our website and CRM are encrypted with HTTPS.',
                  'Access to the CRM requires a staff login, and each staff member can only see the records their role allows.',
                  'Access tokens used to connect with Meta are stored in encrypted form.',
                ]}
              />
              <p>
                No system is completely secure, but we take reasonable technical and organisational measures to protect your
                information from loss, misuse and unauthorised access.
              </p>
            </Section>

            <Section id="retention" title="7. How long we keep your information">
              <p>
                We keep enquiry information for as long as we need it to respond to you and follow up on your enquiry. If you
                book with us, we keep booking records for as long as required by tax, accounting and other legal
                obligations. When information is no longer needed, we delete it or anonymise it. You can ask us to delete
                your information at any time (see section 9).
              </p>
            </Section>

            <Section id="your-rights" title="8. Your rights">
              <p>Subject to applicable law, including India’s Digital Personal Data Protection Act, 2023, you can:</p>
              <Bullets
                items={[
                  'ask what personal information we hold about you and how we use it;',
                  'ask us to correct or update information that is inaccurate or incomplete;',
                  'withdraw your consent and ask us to stop contacting you;',
                  'ask us to delete your personal information;',
                  'raise a concern with us about how your information has been handled.',
                ]}
              />
              <p>To use any of these rights, contact us using the details in section 13.</p>
            </Section>

            <Section id="data-deletion" title="9. Data deletion requests">
              <p>You can ask us to delete the personal information we hold about you, including information we received from Facebook or Instagram Lead Ads:</p>
              <ol className="list-decimal pl-6 space-y-2 marker:text-indigo-500 marker:font-semibold">
                <li>Contact us by email, phone, WhatsApp or through our <Link to="/contact" className="text-indigo-700 underline underline-offset-2">contact page</Link>, with the subject “Data deletion request”.</li>
                <li>Tell us your name and the phone number or email address you used in your enquiry, so we can find your records.</li>
                <li>We may ask you to confirm the request from that phone number or email address to protect your information.</li>
                <li>We will delete your information from our CRM within 30 days and confirm to you once it is done. We may keep a limited record only where the law requires us to, such as invoices for completed bookings.</li>
              </ol>
              <p>
                To remove the connection between your Facebook account and other apps, go to <em>Settings &amp; privacy → Settings → Apps and websites</em> in Facebook.
              </p>
            </Section>

            <Section id="cookies" title="10. Cookies and Meta Pixel">
              <p>
                Our website uses essential cookies to work properly and the Meta Pixel to understand how visitors use our
                website and to measure our advertising. The Meta Pixel may share information such as pages viewed and
                enquiries made with Meta. You can control cookies through your browser settings and manage ad preferences
                in your Facebook or Instagram settings.
              </p>
            </Section>

            <Section id="children" title="11. Children">
              <p>
                Our services are intended for adults. We do not knowingly collect personal information from children under
                18 except as part of a booking made by a parent or guardian, who provides it on the child’s behalf.
              </p>
            </Section>

            <Section id="changes" title="12. Changes to this policy">
              <p>
                We may update this policy from time to time. The latest version will always be available on this page, with
                the date it was last updated shown at the top.
              </p>
            </Section>

            <Section id="contact" title="13. Contact us">
              <p>For any question about this policy, or to make a request about your personal information, contact {COMPANY_NAME}:</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 not-prose">
                {email && (
                  <a href={`mailto:${email}`} className="flex items-center gap-3 p-4 rounded-xl border border-slate-200 hover:border-indigo-300 bg-slate-50">
                    <Mail className="w-5 h-5 text-indigo-600 shrink-0" />
                    <span className="break-all">{email}</span>
                  </a>
                )}
                {phone && (
                  <a href={`tel:${phone.replace(/[^\d+]/g, '')}`} className="flex items-center gap-3 p-4 rounded-xl border border-slate-200 hover:border-indigo-300 bg-slate-50">
                    <Phone className="w-5 h-5 text-indigo-600 shrink-0" />
                    <span>{phone}</span>
                  </a>
                )}
                {whatsappLink && (
                  <a href={whatsappLink} target="_blank" rel="noopener noreferrer" className="flex items-center gap-3 p-4 rounded-xl border border-slate-200 hover:border-indigo-300 bg-slate-50">
                    <MessageCircle className="w-5 h-5 text-indigo-600 shrink-0" />
                    <span>WhatsApp {whatsapp}</span>
                  </a>
                )}
                {address && (
                  <div className="flex items-start gap-3 p-4 rounded-xl border border-slate-200 bg-slate-50">
                    <MapPin className="w-5 h-5 text-indigo-600 shrink-0 mt-0.5" />
                    <span>{address}</span>
                  </div>
                )}
                <Link to="/contact" className="flex items-center gap-3 p-4 rounded-xl border border-slate-200 hover:border-indigo-300 bg-slate-50">
                  <ShieldCheck className="w-5 h-5 text-indigo-600 shrink-0" />
                  <span>Contact form</span>
                </Link>
              </div>
            </Section>
          </article>
        </div>
      </div>
      </main>
      <Footer />
      <WhatsAppButton />
    </div>
  );
}
