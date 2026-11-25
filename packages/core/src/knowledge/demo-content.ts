import { DEMO_BOTS, type Db } from '@replyo/db';
import { addFaqs, addTextSource, listSources, type Source } from './sources.js';

/**
 * Content for the demo bots, so a fresh `docker compose up` has bots that answer from
 * real-looking content, and the eval set (eval/) has something to test against (the store and
 * the clinic). Everything is made up: names, numbers, addresses and links.
 */

export interface DemoContent {
  texts: { title: string; text: string }[];
  faqs: { question: string; answer: string }[];
}

const store: DemoContent = {
  texts: [
    {
      title: 'About Demo Store',
      text: `# About us
Demo Store is an online shop for cotton kurtas, t-shirts and accessories, designed and stitched in Jaipur since 2019. We sell only on demostore.example; we have no physical shop.

# Contact
Email help@demostore.example or call +91 80 4000 1234, Monday to Saturday, 10 am to 7 pm. We reply to emails within one working day.`,
    },
    {
      title: 'Shipping and delivery',
      text: `# Delivery times
We deliver across India in 3-5 working days. Metro cities (Delhi, Mumbai, Bengaluru, Chennai, Kolkata and Hyderabad) usually get orders in 3 working days. Remote pin codes in the North East, the Andaman Islands and Ladakh can take up to 8 working days.

# Shipping charges
Shipping is free on orders above Rs 999. Below that, shipping costs Rs 79.

# Dispatch
Orders placed before 2 pm are dispatched the same working day. You get a tracking link by SMS and email once the order ships.

# International shipping
We don't ship outside India yet.`,
    },
    {
      title: 'Payments',
      text: `# Payment methods
We accept UPI, debit and credit cards, net banking and popular wallets.

# Cash on delivery
Cash on delivery (COD) is available on orders under Rs 5,000, for a fee of Rs 49.

# EMI
No-cost EMI is available on credit cards for orders above Rs 3,000.`,
    },
    {
      title: 'Returns, exchanges and refunds',
      text: `# Returns
You can return any item within 7 days of delivery, unused, unwashed and with its tags. We pick it up from your address for free. Innerwear, socks and items bought in a clearance sale can't be returned.

# Exchanges
You can exchange an item for another size once, for free, within 7 days of delivery.

# Refunds
Refunds go back to the original payment method within 5-7 working days after the item reaches our warehouse. Cash on delivery orders are refunded to your bank account or as store credit, whichever you choose.

# Damaged or wrong items
If an item arrives damaged, or you received the wrong item, write to us within 48 hours with a photo and we'll replace it for free.`,
    },
    {
      title: 'Sizes and care',
      text: `# Size guide
Kurtas come in S (chest 38 inches), M (40 inches), L (42 inches), XL (44 inches) and XXL (46 inches). T-shirts come in the same sizes. If you're between two sizes, pick the bigger one: cotton shrinks a little.

# Fabric
Our kurtas are 100% cotton, mostly hand block printed. Colours can vary slightly from the photos.

# Washing and care
Wash in cold water, by hand or on a gentle cycle, separately for the first two washes. Dry in the shade and iron on medium heat.`,
    },
    {
      title: 'Orders',
      text: `# Tracking an order
Track your order with the link in your shipping SMS or email, or at demostore.example/track with your order number and phone number.

# Changing or cancelling an order
You can cancel or change an order for free until it ships. Once it has shipped, you can return it after delivery instead.`,
    },
  ],
  faqs: [
    {
      question: 'Do you have a physical store?',
      answer: 'No, Demo Store is online only, on demostore.example.',
    },
    {
      question: 'Do you sell gift cards?',
      answer:
        "Yes: gift cards from Rs 500 to Rs 10,000, sent by email. They're valid for one year.",
    },
    {
      question: 'Do you take bulk or corporate orders?',
      answer:
        'Yes, for 25 pieces or more. Email help@demostore.example with what you need, and we send a quote.',
    },
    {
      question: 'Are the kurtas pre-washed?',
      answer: 'Yes, every kurta is pre-washed, so it shrinks very little.',
    },
    {
      question: 'Do you have plus sizes?',
      answer: "Our largest size is XXL (chest 46 inches). We don't make bigger sizes yet.",
    },
    {
      question: 'How do I use a coupon?',
      answer:
        "Enter the code in the 'Coupon code' box at checkout. Only one coupon works per order.",
    },
  ],
};

const clinic: DemoContent = {
  texts: [
    {
      title: 'About Demo Clinic',
      text: `# About us
Demo Clinic is a family clinic in Indiranagar, Bengaluru, at 12, 3rd Cross, 100 Feet Road, above the Demo Pharmacy. It opened in 2015.

# Doctors
Dr. Anjali Rao is a general physician with 15 years of experience. She sees patients Monday to Saturday.
Dr. Vikram Iyer is a paediatrician, a doctor for children. He sees children on Tuesday, Thursday and Saturday, from 10 am to 1 pm.

# Contact
Call the front desk on +91 80 4000 5678, or write to care@democlinic.example.`,
    },
    {
      title: 'Timings and appointments',
      text: `# Opening hours
We're open Monday to Saturday, 9 am to 7 pm, with a lunch break from 1:30 to 2:30 pm. We're closed on Sundays and national holidays.

# Appointments
Book an appointment by calling the front desk on +91 80 4000 5678, or at the front desk. Online booking isn't available yet.

# Walk-ins
Walk-ins are welcome before 5 pm. Patients with appointments are seen first, so walk-ins may wait up to an hour.

# Cancelling an appointment
Please call us at least 2 hours before to cancel or move an appointment.`,
    },
    {
      title: 'Fees and payment',
      text: `# Consultation fees
A consultation with Dr. Rao costs Rs 600. A consultation with Dr. Iyer costs Rs 700. A follow-up visit within 7 days of the first one is free.

# Payment
We accept cash, UPI and cards.

# Insurance
We don't offer cashless insurance. We give an itemised bill that you can submit to your insurer for reimbursement.`,
    },
    {
      title: 'Services and tests',
      text: `# Services
General check-ups, treatment of fevers, colds and infections, diabetes and blood pressure follow-ups, children's vaccinations and minor dressings.

# Vaccinations
We give children all the vaccines on the Indian Academy of Paediatrics schedule, and flu and tetanus shots to adults. Please bring the vaccination card.

# Lab tests
Blood samples are collected from 8 am to 10 am, Monday to Saturday. Most reports are ready in 24 hours and are sent on WhatsApp. Some tests need you to fast for 10-12 hours; the front desk tells you when you book.

# Health check-up packages
The Basic package (Rs 1,499) has a blood count, a blood sugar test and a cholesterol test. The Full package (Rs 3,499) adds thyroid, liver and kidney tests, an ECG and a consultation with Dr. Rao.`,
    },
    {
      title: 'Visiting the clinic',
      text: `# Parking
Two-wheelers can park for free in front of the building. Cars park on the street.

# Accessibility
The clinic is on the first floor. The building has a lift and a ramp, so it is wheelchair accessible.

# Emergencies
Demo Clinic is not an emergency centre. In an emergency, call 112 or 108 for an ambulance, or go to the nearest hospital.

# What to bring
Bring your previous prescriptions and test reports, and a list of the medicines you take.`,
    },
  ],
  faqs: [
    {
      question: 'Do you do home visits?',
      answer: "No, we don't do home visits, and lab samples can't be collected at home either.",
    },
    {
      question: 'Do you have a pharmacy?',
      answer:
        'The Demo Pharmacy on the ground floor of our building is a separate shop, open from 8 am to 10 pm every day.',
    },
    {
      question: 'Can I get a medical certificate?',
      answer: 'Yes, Dr. Rao can give a medical or fitness certificate after a consultation.',
    },
    {
      question: 'Do you offer teleconsultations?',
      answer:
        'Yes: video consultations with Dr. Rao, for follow-ups only, Monday to Friday from 5 to 6 pm. Call the front desk to book one.',
    },
    {
      question: 'Which languages do the doctors speak?',
      answer:
        'Dr. Rao speaks English, Hindi and Kannada. Dr. Iyer speaks English, Tamil and Kannada.',
    },
    {
      question: 'Is there a lady doctor?',
      answer: 'Yes, Dr. Anjali Rao.',
    },
  ],
};

const academy: DemoContent = {
  texts: [
    {
      title: 'About Demo Academy',
      text: `# About us
Demo Academy teaches spoken English to adults and college students in Koramangala, Bengaluru, and online. Batches are small: at most 12 people.

# Courses
Spoken English Basics (8 weeks, Rs 6,000) is for people who understand English but hesitate to speak. Fluency Plus (12 weeks, Rs 9,500) is for confident speakers who want to sound natural at work. Interview Ready (4 weeks, Rs 4,000) prepares you for job interviews in English.

# Batches
Weekday evening batches meet on Monday, Wednesday and Friday, 7 to 8:30 pm. Weekend batches meet on Saturday and Sunday, 10 am to 12:30 pm. Every course runs in class and online.

# Free demo class
A free demo class runs every Saturday at 11 am, in class and online. Say you're interested in the chat, and the team will call you to book a seat.`,
    },
  ],
  faqs: [
    {
      question: 'Can I pay in instalments?',
      answer:
        'Yes: Fluency Plus can be paid in two parts, half at the start and half after 6 weeks.',
    },
    {
      question: 'Do you give a certificate?',
      answer: 'Yes, a Demo Academy certificate when you finish a course with 80% attendance.',
    },
    {
      question: 'What if I miss a class?',
      answer: 'Join the same lesson in another batch that week, or watch its recording online.',
    },
  ],
};

export const DEMO_CONTENT = { store, clinic, academy } as const;
export type DemoBot = keyof typeof DEMO_CONTENT;

/** Adds one demo bot's content to a bot. Returns the new sources, to be read by the worker. */
export async function addDemoContent(
  db: Db,
  target: { tenantId: string; botId: string },
  which: DemoBot,
): Promise<Source[]> {
  const content = DEMO_CONTENT[which];
  const sources: Source[] = [];
  for (const text of content.texts) {
    sources.push(await addTextSource(db, target.tenantId, target.botId, text));
  }
  sources.push(await addFaqs(db, target.tenantId, target.botId, content.faqs));
  return sources;
}

/** Local and test only: content for the demo bots that have none (owner edits stay). */
export async function seedDemoContent(db: Db): Promise<Source[]> {
  const created: Source[] = [];
  for (const [which, bot] of [
    ['store', DEMO_BOTS[0]],
    ['clinic', DEMO_BOTS[1]],
    ['academy', DEMO_BOTS[2]],
  ] as const) {
    if ((await listSources(db, bot.tenantId, bot.id)).length > 0) continue;
    created.push(...(await addDemoContent(db, { tenantId: bot.tenantId, botId: bot.id }, which)));
  }
  return created;
}
