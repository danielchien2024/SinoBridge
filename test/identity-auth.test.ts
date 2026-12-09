import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuthService } from '../src/app/auth-service.ts';
import { evaluateGroupAccess, isAuthorizer } from '../src/domain/authorization.ts';
import { brazilianMobileAlternate, normalizeJid, normalizePhone, phoneFromJid, refIds } from '../src/domain/identity.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { FakeClock, FakeLogSink, FakeWhatsApp, makeTestConfig } from './fakes.ts';

describe('identity & presence-based authorization', () => {
  it('normalizes legacy @c.us, device suffixes, phones and LIDs', () => {
    assert.equal(normalizeJid('5511999991111:12@s.whatsapp.net'), '5511999991111@s.whatsapp.net');
    assert.equal(normalizeJid('5511999991111@c.us'), '5511999991111@s.whatsapp.net');
    assert.equal(phoneFromJid('5511999991111:4@s.whatsapp.net'), '5511999991111');
    assert.equal(phoneFromJid('123456@lid'), null);
    assert.equal(normalizePhone('+55 (11) 99999-1111'), '5511999991111');
    assert.equal(normalizePhone('123'), null);
    assert.deepEqual(refIds({ jid: '777@lid', phone: '+55 11 99999-1111' }), {
      jid: '777@lid',
      lid: '777@lid',
      phone: '5511999991111',
    });
  });

  it('evaluates group access fail-closed under uncertainty', () => {
    const auths = new Set(['5511999991111', '888@lid']);
    assert.equal(evaluateGroupAccess(null, auths).status, 'uncertain');
    assert.equal(evaluateGroupAccess([], auths).status, 'uncertain');
    assert.equal(evaluateGroupAccess([{ jid: '111@lid', phone: null }], auths).status, 'uncertain');
    assert.equal(
      evaluateGroupAccess([{ jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' }, { jid: '111@lid', phone: null }], auths).status,
      'authorized',
    );
    assert.equal(evaluateGroupAccess([{ jid: '888@lid', phone: null }], auths).status, 'authorized');
    assert.equal(
      evaluateGroupAccess([{ jid: '5511777770000@s.whatsapp.net', phone: '5511777770000' }], auths).status,
      'unauthorized',
    );
  });

  it('requires confirmation delay + fresh recheck before leaving unauthorized group', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const clock = new FakeClock();
    const wa = new FakeWhatsApp();
    const log = new FakeLogSink({ clock }).logger;
    const config = makeTestConfig({ LEAVE_CONFIRM_DELAY_MS: '60000' });
    const auth = new AuthService({ store, wa, config, clock, log });

    const groupId = '1203630001@g.us';
    wa.groups.set(groupId, [
      { jid: '5511900000000@s.whatsapp.net', phone: '5511900000000' }, // bot
      { jid: '5511888880000@s.whatsapp.net', phone: '5511888880000' }, // stranger
    ]);

    assert.equal(await auth.checkGroupForMessage(groupId, 'Random Group'), 'pending_leave');
    assert.deepEqual(wa.leftGroups, []);

    // Before delay expires: does not leave.
    clock.advance(30_000);
    assert.deepEqual(await auth.processPendingLeaves(), []);
    assert.deepEqual(wa.leftGroups, []);

    // After delay expires + fresh recheck still unauthorized -> leaves.
    clock.advance(31_000);
    assert.deepEqual(await auth.processPendingLeaves(), [groupId]);
    assert.deepEqual(wa.leftGroups, [groupId]);
    assert.equal(store.getChat(groupId)?.status, 'left');
  });

  it('cancels leave if authorizer joins or metadata becomes uncertain during confirmation window', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const clock = new FakeClock();
    const wa = new FakeWhatsApp();
    const log = new FakeLogSink({ clock }).logger;
    const config = makeTestConfig({ LEAVE_CONFIRM_DELAY_MS: '60000' });
    const auth = new AuthService({ store, wa, config, clock, log });

    const g1 = '1203630002@g.us';
    const g2 = '1203630003@g.us';
    wa.groups.set(g1, [{ jid: '5511888880000@s.whatsapp.net' }]);
    wa.groups.set(g2, [{ jid: '5511888880000@s.whatsapp.net' }]);

    assert.equal(await auth.evaluateGroup(g1), 'pending_leave');
    assert.equal(await auth.evaluateGroup(g2), 'pending_leave');

    // g1 gets an authorizer; g2 loses metadata (uncertain).
    wa.groups.set(g1, [{ jid: '5511888880000@s.whatsapp.net' }, { jid: '5511999991111@s.whatsapp.net' }]);
    wa.metadataErrorChats.add(g2);

    clock.advance(61_000);
    assert.deepEqual(await auth.processPendingLeaves(), []);
    assert.deepEqual(wa.leftGroups, []);
    assert.equal(store.getChat(g1)?.status, 'active');
    assert.equal(store.getChat(g2)?.status, 'suspended');
  });

  it('stops service when last authorizer leaves and retains LID links across restarts', async () => {
    const db = openDatabase(':memory:');
    const clock = new FakeClock();
    const wa = new FakeWhatsApp();
    const log = new FakeLogSink({ clock }).logger;
    const config = makeTestConfig();

    const store1 = new Store(db);
    const auth1 = new AuthService({ store: store1, wa, config, clock, log });
    const groupId = '1203630004@g.us';

    // Learn LID <-> phone link for authorizer.
    wa.groups.set(groupId, [
      { jid: 'authorizer_1@lid', phone: '5511999991111' },
      { jid: '5511777770000@s.whatsapp.net' },
    ]);
    assert.equal(await auth1.evaluateGroup(groupId), 'active');

    // Simulate restart (new Store & AuthService on same DB) where WhatsApp sends ONLY LID.
    const store2 = new Store(db);
    const auth2 = new AuthService({ store: store2, wa, config, clock, log });
    wa.groups.set(groupId, [{ jid: 'authorizer_1@lid' }, { jid: '5511777770000@s.whatsapp.net' }]);
    await auth2.onReconnect();
    assert.equal(store2.getChat(groupId)?.status, 'active');

    // Last authorizer leaves -> immediately stops being active.
    wa.groups.set(groupId, [{ jid: '5511777770000@s.whatsapp.net' }]);
    assert.equal(await auth2.onParticipantsChanged(groupId), 'pending_leave');
    assert.equal(store2.getChat(groupId)?.status, 'pending_leave');
  });

  it('treats bot-alone group as unauthorized', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const clock = new FakeClock();
    const wa = new FakeWhatsApp();
    const log = new FakeLogSink({ clock }).logger;
    const auth = new AuthService({ store, wa, config: makeTestConfig(), clock, log });

    const groupId = '1203630005@g.us';
    wa.groups.set(groupId, [{ jid: '999000111@lid' }]);
    assert.equal(await auth.evaluateGroup(groupId), 'pending_leave');
  });

  it('matches Brazilian 12/13-digit mobile numbers safely without creating unsafe landline or foreign equivalences', () => {
    // Pre-2016 mobile range [6-9] after leading 9: safe 1-to-1 ANATEL equivalence.
    assert.equal(brazilianMobileAlternate('5541999991111'), '554199991111');
    assert.equal(brazilianMobileAlternate('554199991111'), '5541999991111');
    assert.equal(brazilianMobileAlternate('5511961234567'), '551161234567');
    assert.equal(brazilianMobileAlternate('551161234567'), '5511961234567');

    // Landlines [2-5], post-2016 9[0-5] mobiles, invalid DDDs, and non-BR numbers: NEVER equivalenced.
    assert.equal(brazilianMobileAlternate('551133334444'), null);
    assert.equal(brazilianMobileAlternate('5511933334444'), null);
    assert.equal(brazilianMobileAlternate('5511951234567'), null);
    assert.equal(brazilianMobileAlternate('5500999991111'), null);
    assert.equal(brazilianMobileAlternate('5510999991111'), null);
    assert.equal(brazilianMobileAlternate('8613800138000'), null);
    assert.equal(brazilianMobileAlternate('14155551234'), null);

    // Authorization matches 13-digit config against 12-digit WhatsApp JID (and vice versa), never colliding with landlines.
    const auths13 = new Set(['5541988881111', '5511933334444']);
    assert.equal(isAuthorizer({ jid: '554188881111@s.whatsapp.net', phone: '554188881111' }, auths13), true);
    assert.equal(isAuthorizer({ jid: '551133334444@s.whatsapp.net', phone: '551133334444' }, auths13), false);

    const auths12 = new Set(['554188881111']);
    assert.equal(isAuthorizer({ jid: '5541988881111@s.whatsapp.net', phone: '5541988881111' }, auths12), true);
  });

  it('revokes authorization immediately even when groupMetadata briefly echoes the departed authorizer, and re-verifies active TTL', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const clock = new FakeClock();
    const wa = new FakeWhatsApp();
    const log = new FakeLogSink({ clock }).logger;
    const config = makeTestConfig({ LEAVE_CONFIRM_DELAY_MS: '600000' });
    const auth = new AuthService({ store, wa, config, clock, log });

    const groupId = '1203630006@g.us';
    const authorizerRef = { jid: 'auth_lid@lid', lid: 'auth_lid@lid', phone: '5511999991111' };
    const friendRef = { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' };
    wa.groups.set(groupId, [{ jid: '999000111@lid' }, authorizerRef, friendRef]);
    assert.equal(await auth.checkGroupForMessage(groupId, 'Grupo Teste'), 'active');

    // Authorizer leaves, BUT WhatsApp groupMetadata is still stale and echoes the authorizer!
    const statusAfterLeave = await auth.onParticipantsChanged(groupId, {
      action: 'remove',
      participants: [{ jid: 'auth_lid@lid', lid: 'auth_lid@lid' }],
    });
    assert.equal(statusAfterLeave, 'pending_leave', 'revocation must be immediate even with stale groupMetadata');
    assert.equal(store.getChat(groupId)?.status, 'pending_leave');

    // Re-adding the authorizer immediately clears the removal filter and reactivates the group.
    const statusAfterRejoin = await auth.onParticipantsChanged(groupId, {
      action: 'add',
      participants: [authorizerRef],
    });
    assert.equal(statusAfterRejoin, 'active');

    // Even if WhatsApp silently drops a remove event, active TTL (2 min) forces fresh recheck on next message.
    wa.groups.set(groupId, [{ jid: '999000111@lid' }, friendRef]);
    clock.advance(2 * 60_000 + 1000);
    assert.equal(await auth.checkGroupForMessage(groupId), 'pending_leave');
  });
});
