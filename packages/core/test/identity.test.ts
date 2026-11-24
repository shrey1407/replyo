/** Only what a channel vouched for counts as who a customer is (D-015). */
import { describe, expect, it } from 'vitest';
import { verifiedIdentityOf } from '../src/index.js';

const contact = {
  externalId: '919876543210',
  phoneE164: null,
  phoneVerifiedAt: null,
  email: null,
  emailVerifiedAt: null,
};
const now = new Date();

describe('a verified identity', () => {
  it('has only the details a channel vouched for', () => {
    expect(verifiedIdentityOf(contact)).toEqual({});
    expect(verifiedIdentityOf({ ...contact, phoneE164: '+919876543210' })).toEqual({});
    expect(
      verifiedIdentityOf({ ...contact, phoneE164: '+919876543210', phoneVerifiedAt: now }),
    ).toEqual({ phoneE164: '+919876543210' });
  });

  it("knows a signed-in web user, and the email their owner's server vouched for", () => {
    const web = { ...contact, externalId: 'user:42', email: 'Ravi@Example.com' };
    expect(verifiedIdentityOf(web)).toEqual({ userId: '42' });
    expect(verifiedIdentityOf({ ...web, emailVerifiedAt: now })).toEqual({
      userId: '42',
      email: 'ravi@example.com',
    });
    expect(verifiedIdentityOf({ ...contact, externalId: 'visitor:abc' })).toEqual({});
  });
});
