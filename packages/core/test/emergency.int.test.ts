/**
 * Emergencies (D-120), on the fake Telegram with the mock AI: when someone may be in danger,
 * whatever the bot sends starts with Replyo's own 112/108 line — on a bot with a team (then the
 * chat is handed over too, and the team is told why), on one without, through the "talk to a
 * person" fast path, and in Hindi. The AI only raises the flag; the words are code's.
 */
import { MockLlmProvider, type LlmRequest, type LlmProvider } from '@replyo/llm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, schema, type Harness, type TestBusiness } from '../../../test/harness.js';
import { buttonsOf, buttonTap, textUpdate } from '../../../test/telegram-updates.js';
import { addTextSource, ingestSource, texts } from '../src/index.js';

let h: Harness;
let personCounter = 870_000_000;
const newPerson = (languageCode = 'en') => ({ userId: (personCounter += 1), languageCode });
type Person = ReturnType<typeof newPerson>;

beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

async function consented(business: TestBusiness, person: Person = newPerson()) {
  await business.receive(textUpdate('/start', person));
  const notice = business
    .sent()
    .findLast((s) => String(s.params.chat_id) === String(person.userId));
  await business.receive(
    buttonTap(
      buttonsOf(notice).find((d) => d.startsWith('v1:consent:'))!,
      person,
    ),
  );
  return person;
}
const lastTo = (business: TestBusiness, person: Person) =>
  business
    .sent()
    .filter((s) => String(s.params.chat_id) === String(person.userId))
    .at(-1)!;

/** A bot with something to search: only then does the understand step (and its fast paths) run. */
async function withContent(business: TestBusiness) {
  const source = await addTextSource(h.db, business.tenantId, business.replyoBotId, {
    title: 'Clinic timings',
    text: 'The clinic is open from 9 am to 7 pm, Monday to Saturday. Blood tests are done from 8 to 10 am.',
  });
  expect(
    (await ingestSource(h.deps, { tenantId: business.tenantId, sourceId: source.id })).status,
  ).toBe('ready');
}

async function handoffsOf(business: TestBusiness) {
  return business.query((tx) => tx.select().from(schema.handoffs));
}

async function withAi<T>(llm: LlmProvider, work: () => Promise<T>): Promise<T> {
  const original = h.deps.llm;
  h.deps.llm = llm;
  try {
    return await work();
  } finally {
    h.deps.llm = original;
  }
}

const FAINTED = "My father fainted and isn't waking up!";

describe('emergencies (D-120)', () => {
  it('a bot with a team: the 112 line first, then the handover, and the team is told why', async () => {
    const clinic = await h.business('Sunrise Clinic', { healthTopics: true });
    const ravi = await consented(clinic);
    const result = await clinic.receive(textUpdate(FAINTED, ravi));
    expect(result.ai[0]).toMatchObject({ status: 'handoff', emergency: true });
    expect(lastTo(clinic, ravi).text).toBe(
      texts.emergencyFirst('en', texts.handoffText('en', 'Sunrise Clinic')),
    );
    expect(await handoffsOf(clinic)).toEqual([
      expect.objectContaining({ endedAt: null, note: texts.EMERGENCY_NOTE }),
    ]);
  });

  it('a bot without a team: the 112 line, never a silent "no person here"', async () => {
    const clinic = await h.business('Hilltop Clinic', { template: 'qa', healthTopics: true });
    const ravi = await consented(clinic);
    const result = await clinic.receive(textUpdate(FAINTED, ravi));
    expect(result.ai[0]).toMatchObject({ status: 'replied', emergency: true });
    // The mock, like a real model told the line is sent for it, writes nothing more.
    expect(lastTo(clinic, ravi).text).toBe(texts.emergencyLine('en'));
    expect(await handoffsOf(clinic)).toEqual([]);
  });

  it('"get me a person" in an emergency: the fast path skips the answer step, not the line', async () => {
    const shop = await h.business('Corner Pharmacy');
    await withContent(shop);
    const asha = await consented(shop);
    const result = await shop.receive(
      textUpdate('My father fainted, I need to talk to a real person now', asha),
    );
    expect(result.ai[0]).toMatchObject({ status: 'handoff', reason: 'asked', emergency: true });
    expect(lastTo(shop, asha).text).toBe(
      texts.emergencyFirst('en', texts.handoffText('en', 'Corner Pharmacy')),
    );

    // The same on a bot without a team: the line, then how to reach the business.
    const clinic = await h.business('Valley Clinic', {
      template: 'qa',
      healthTopics: true,
      fallbackContact: '+91 98765 43210',
    });
    await withContent(clinic);
    const ravi = await consented(clinic);
    await clinic.receive(textUpdate('Someone is not breathing, I need a person!', ravi));
    expect(lastTo(clinic, ravi).text).toBe(
      texts.emergencyFirst('en', texts.noHandoffText('en', 'Valley Clinic', '+91 98765 43210')),
    );
  });

  it('in Hindi, the line is in Hindi', async () => {
    const clinic = await h.business('Gupta Clinic', { template: 'qa', healthTopics: true });
    const priya = await consented(clinic, newPerson('hi'));
    await clinic.receive(textUpdate('मेरे पापा बेहोश हो गए हैं, उठ नहीं रहे!', priya));
    expect(lastTo(clinic, priya).text).toBe(texts.emergencyLine('hi'));
  });

  it("keeps a model's own reply after the line, when it wrote one", async () => {
    const clinic = await h.business('Lake Clinic', { template: 'qa', healthTopics: true });
    const ravi = await consented(clinic);
    const llm = new MockLlmProvider({
      respond: (request: LlmRequest) => ({
        reply: 'Please stay with him and keep him lying down.',
        no_reply: false,
        needs_human: false,
        emergency: request.output.name === 'bot_reply',
        not_sure: false,
        sources: [],
      }),
    });
    await withAi(llm, () => clinic.receive(textUpdate('He collapsed in the street', ravi)));
    expect(lastTo(clinic, ravi).text).toBe(
      texts.emergencyFirst('en', 'Please stay with him and keep him lying down.'),
    );
  });

  it('an ordinary question gets no emergency line', async () => {
    const clinic = await h.business('Calm Clinic', { template: 'qa', healthTopics: true });
    const ravi = await consented(clinic);
    const result = await clinic.receive(textUpdate('What are your timings?', ravi));
    expect(result.ai[0]?.emergency).toBeUndefined();
    expect(lastTo(clinic, ravi).text).not.toContain('112');
  });
});
