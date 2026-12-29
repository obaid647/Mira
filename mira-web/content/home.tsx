export const description = 'AI Receptionist for Canadian Businesses';
export const email = 'contact.mirahq@gmail.com';
export const demo = 'mailto:' + email + '?subject=Request%20a%20Demo';

export function HomeContent() {
  return (
    <>
    <section id="hero">
      <p><strong>AI Receptionist for Canadian Businesses</strong></p>
      <h1>Mira handles the calls and your business keeps moving.</h1>
      <p>Mira is an AI-powered receptionist that answers customer calls, schedules appointments, provides business information, and captures customer inquiries.</p>
      <p>Spend less time answering the phone and more time running your business.</p>
      <div className="actions">
        <a className="button" href={demo}>Request a Demo</a>
        <a href="#features">Explore Features</a>
      </div>
    </section>
    <section id="overview">
      <h2>Built Around Your Business</h2>
      <p>Every business operates differently. Your receptionist should understand how yours works.</p>
      <p>Mira is configured around your services, pricing, operating hours, appointment policies, and customer communication preferences.</p>
      <p>Whether you're managing a small business or a growing team, Mira helps you handle customer calls without adding unnecessary work to your day.</p>
    </section>
    <section id="features">
      <h2>Everything Your Receptionist Needs</h2>
      <div className="items">
        <div>
          <h3>Intelligent Call Handling</h3>
          <p>Answer incoming calls, understand customer requests, and provide relevant information based on your business's instructions.</p>
        </div>
        <div>
          <h3>Appointment Management</h3>
          <p>Check availability, book appointments, reschedule existing bookings, and handle cancellations through your connected calendar.</p>
        </div>
        <div>
          <h3>Business Information</h3>
          <p>Provide customers with information about your services, operating hours, service areas, pricing, and business policies.</p>
        </div>
        <div>
          <h3>Estimates and Pricing</h3>
          <p>Provide preliminary service estimates based on your approved pricing and business requirements.</p>
        </div>
        <div>
          <h3>Customer Inquiries</h3>
          <p>Capture customer details, service requests, and inquiries that require additional attention from your team.</p>
        </div>
        <div>
          <h3>SMS Communications</h3>
          <p>Send appointment confirmations, verification links, and appointment updates with appropriate customer consent.</p>
        </div>
        <div>
          <h3>Call Summaries</h3>
          <p>Receive concise summaries of customer conversations and relevant call outcomes to help your team stay informed.</p>
        </div>
        <div>
          <h3>Personalized Configuration</h3>
          <p>Adapt Mira to your business's services, scheduling requirements, communication preferences, and operating procedures.</p>
        </div>
      </div>
    </section>
    <section id="how-it-works">
      <h2>How It Works</h2>
      <div className="items">
        <div>
          <h3>01 — Tell Us About Your Business</h3>
          <p>Provide your business information, services, pricing, operating hours, and appointment requirements.</p>
        </div>
        <div>
          <h3>02 — We Configure Mira</h3>
          <p>Mira is configured and tested using your approved business information, communication preferences, and supported integrations.</p>
        </div>
        <div>
          <h3>03 — Connect Your Phone and Calendar</h3>
          <p>Use a supported telephone number arrangement and authorize your calendar integration to enable call handling and appointment management.</p>
        </div>
        <div>
          <h3>04 — Start Handling Customer Calls</h3>
          <p>Once your configuration is approved, Mira begins handling customer inquiries, managing appointments, and capturing information for your team.</p>
        </div>
      </div>
    </section>
    <section id="businesses">
      <h2>Built for Real Businesses</h2>
      <p>Mira is designed for businesses that receive customer calls, manage appointments, or provide service information over the phone.</p>
      <ul>
        <li>Home services and contractors</li>
        <li>Automotive and repair businesses</li>
        <li>Cleaning and maintenance companies</li>
        <li>Salons and personal care businesses</li>
        <li>Professional service businesses</li>
        <li>Local service providers</li>
        <li>Small and growing businesses</li>
      </ul>
      <p>Mira adapts to your business rather than requiring your business to adapt to a new workflow.</p>
    </section>
    <section id="integrations">
      <h2>Connected to the Tools You Use</h2>
      <div className="items">
        <div>
          <h3>Google Calendar</h3>
          <p>Mira integrates with Google Calendar to help businesses manage appointments directly through telephone conversations.</p>
          <p>With your authorization, Mira can:</p>
          <ul>
            <li>Check calendar availability.</li>
            <li>Create appointment events.</li>
            <li>Retrieve existing appointments.</li>
            <li>Reschedule appointments.</li>
            <li>Cancel appointments.</li>
          </ul>
          <p>Google Calendar access is used to provide authorized scheduling and appointment management functionality. Businesses can revoke access at any time.</p>
          <p>For more information about how Mira accesses, uses, and protects Google user data, please review our <a href="/privacy">Privacy Policy</a>.</p>
        </div>
        <div>
          <h3>Telephone and SMS</h3>
          <p>Mira uses supported telecommunications services to handle customer calls and facilitate appointment-related text communications.</p>
          <p>Businesses can discuss available telephone number and integration arrangements during onboarding.</p>
        </div>
      </div>
    </section>
    <section id="control">
      <h2>Privacy and Control</h2>
      <p>Your business information should remain under your control.</p>
      <p>Mira is designed to process information necessary to deliver your configured receptionist services.</p>
      <ul>
        <li>Business-specific configurations.</li>
        <li>Authorized calendar access.</li>
        <li>Encrypted storage of Google OAuth refresh tokens.</li>
        <li>AI and call recording disclosures.</li>
        <li>Limited retention of voice conversation data.</li>
        <li>No full call recordings or transcripts stored in Mira's application database.</li>
      </ul>
      <p>Learn more about our information handling practices in our <a href="/privacy">Privacy Policy</a>.</p>
      <p><strong>Link:</strong> Read Our <a href="/privacy">Privacy Policy</a></p>
    </section>
    <section id="faq">
      <h2>Frequently Asked Questions</h2>
      <div className="items">
        <div>
          <h3>What is Mira?</h3>
          <p>Mira is an AI-powered receptionist that helps businesses answer telephone calls, manage appointments, provide business information, and capture customer inquiries.</p>
        </div>
        <div>
          <h3>Can I use my existing business phone number?</h3>
          <p>Mira supports different telephone number arrangements. We will work with you during onboarding to determine a suitable option for your business.</p>
        </div>
        <div>
          <h3>Can Mira book appointments directly?</h3>
          <p>Yes. When connected to an authorized Google Calendar, Mira can check availability and create, reschedule, or cancel appointments based on your configured scheduling policies.</p>
        </div>
        <div>
          <h3>Can Mira provide pricing and estimates?</h3>
          <p>Yes. Mira can communicate pricing and provide preliminary estimates based on information approved by your business.</p>
        </div>
        <div>
          <h3>Can I customize what Mira says?</h3>
          <p>Yes. Mira is configured using your business information, services, communication preferences, pricing, and operating procedures.</p>
        </div>
        <div>
          <h3>Does Mira replace my entire receptionist team?</h3>
          <p>Mira is designed to assist with routine customer communications and appointment management. Requests requiring human judgment or additional assistance can be captured for your team to review.</p>
        </div>
        <div>
          <h3>How much does Mira cost?</h3>
          <p>Mira uses a monthly subscription model with included usage minutes and additional usage charges where applicable.</p>
          <p>Pricing depends on your business's requirements and expected call volume. Contact us to discuss a suitable service plan.</p>
        </div>
        <div>
          <h3>Where is Mira available?</h3>
          <p>Mira currently serves businesses in Canada.</p>
        </div>
      </div>
    </section>
    <section id="contact">
      <h2>Let Mira Handle Your Next Call</h2>
      <p>Find out how Mira can help your business manage customer calls, appointments, and everyday inquiries.</p>
      <div className="actions">
        <a className="button" href={demo}>Request a Demo</a>
        <a href={`mailto:${email}`}>Contact Us</a>
      </div>
      <p>Contact email: <a href={`mailto:${email}`}>{email}</a></p>
    </section>
    </>
  );
}
