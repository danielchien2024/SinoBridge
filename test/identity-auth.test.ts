import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuthService } from '../src/app/auth-service.ts';
import { evaluateGroupAccess, isAuthorizer } from '../src/domain/authorization.ts';
import { normalizeJid, normalizePhone, phoneFromJid, refIds } from '../src/domain/identity.ts';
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

  it('matches authorizers strictly by exact configured phone or LID without implicit number equivalence', () => {
    const auths = new Set(['554188881111', '888@lid']);
    assert.equal(isAuthorizer({ jid: '554188881111@s.whatsapp.net', phone: '554188881111' }, auths), true);
    assert.equal(isAuthorizer({ jid: '5541988881111@s.whatsapp.net', phone: '5541988881111' }, auths), false);
    assert.equal(isAuthorizer({ jid: '888@lid', phone: null }, auths), true);
  });

  it('revokes authorization immediately under stale metadata, prevents premature reactivation, and invalidates active groups on reconnect', async () => {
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
    assert.equal(await auth.isGroupActive(groupId), false);

    // Subsequent message within TTL stays pending_leave without re-activating on stale metadata.
    clock.advance(30_000);
    assert.equal(await auth.checkGroupForMessage(groupId), 'pending_leave');

    // Re-adding the authorizer immediately clears the removal filter and reactivates the group.
    assert.equal(
      await auth.onParticipantsChanged(groupId, { action: 'add', participants: [authorizerRef] }),
      'active',
    );

    // On reconnect, cached active status is invalidated synchronously before re-evaluation completes.
    wa.groups.set(groupId, [{ jid: '999000111@lid' }, friendRef]);
    await auth.onReconnect();
    assert.equal(store.getChat(groupId)?.status, 'pending_leave');
  });

  it('invalidates active groups on disconnect and prevents stale in-flight metadata from resurrecting active status', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const clock = new FakeClock();
    const wa = new FakeWhatsApp();
    const log = new FakeLogSink({ clock }).logger;
    const auth = new AuthService({ store, wa, config: makeTestConfig(), clock, log });

    const groupId = '1203630007@g.us';
    const members = [
      { jid: '999000111@lid' },
      { jid: '5511999991111@s.whatsapp.net', phone: '5511999991111' },
      { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
    ];
    wa.groups.set(groupId, members);
    assert.equal(await auth.checkGroupForMessage(groupId, 'Grupo Rede'), 'active');
    assert.equal(await auth.isChatAuthorized(groupId), true);

    // Disconnect invalidates active group freshness immediately and blocks authorization.
    wa.connected = false;
    auth.onDisconnect();
    assert.equal(store.getChat(groupId)?.evaluatedAt, null);
    assert.equal(await auth.isChatAuthorized(groupId), false);
    assert.equal(await auth.checkGroupForMessage(groupId), 'suspended');

    // In-flight getGroupMetadata resolving AFTER a disconnect must NOT cache active status.
    wa.connected = true;
    let enteredMeta!: () => void;
    const metaEntered = new Promise<void>((r) => {
      enteredMeta = r;
    });
    let releaseMeta!: () => void;
    const origGet = wa.getGroupMetadata.bind(wa);
    wa.getGroupMetadata = async (id: string) => {
      enteredMeta();
      await new Promise<void>((r) => {
        releaseMeta = r;
      });
      return origGet(id);
    };

    const evalPromise = auth.evaluateGroup(groupId);
    await metaEntered;
    wa.connected = false;
    auth.onDisconnect();
    releaseMeta();

    assert.equal(await evalPromise, 'suspended');
    assert.equal(store.getChat(groupId)?.evaluatedAt, null);
    assert.equal(await auth.isGroupActive(groupId), false);
  });

  it('immediately reactivates group on authorizer add even under stale groupMetadata, and never queries metadata after bot leaves', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const clock = new FakeClock();
    const wa = new FakeWhatsApp();
    const log = new FakeLogSink({ clock }).logger;
    const config = makeTestConfig({ LEAVE_CONFIRM_DELAY_MS: '600000' });
    const auth = new AuthService({ store, wa, config, clock, log });

    const groupId = '1203630008@g.us';
    const botRef = { jid: '999000111@lid' };
    const authRef = { jid: 'auth_lid@lid', lid: 'auth_lid@lid', phone: '5511999991111' };
    const friendRef = { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' };

    wa.groups.set(groupId, [botRef, authRef, friendRef]);
    assert.equal(await auth.checkGroupForMessage(groupId, 'Grupo Reativação'), 'active');

    // 1. Authorizer leaves -> pending_leave (with stale metadata still echoing authorizer).
    assert.equal(await auth.onParticipantsChanged(groupId, { action: 'remove', participants: [authRef] }), 'pending_leave');
    assert.equal(await auth.isGroupActive(groupId), false);

    // 2. Authorizer rejoins while WhatsApp groupMetadata is STILL stale (missing the re-added authorizer!).
    wa.groups.set(groupId, [botRef, friendRef]);
    assert.equal(
      await auth.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: 'auth_lid@lid', lid: 'auth_lid@lid' }] }),
      'active',
      're-adding authorizer must restore active immediately even when groupMetadata lags behind',
    );
    assert.equal(store.getChat(groupId)?.leaveAfter, null);
    assert.equal(await auth.isGroupActive(groupId), true);

    // 3. Authorizer leaves again, confirmation delay elapses -> bot leaves group (`left`).
    assert.equal(await auth.onParticipantsChanged(groupId, { action: 'remove', participants: [authRef] }), 'pending_leave');
    clock.advance(601_000);
    assert.deepEqual(await auth.processPendingLeaves(), [groupId]);
    assert.equal(store.getChat(groupId)?.status, 'left');

    // 4. WhatsApp delivers the bot's own removal event after leaveGroup:
    //    MUST NOT call getGroupMetadata (would fail with forbidden) and MUST preserve `left`!
    let metadataCallsAfterLeave = 0;
    const origGet = wa.getGroupMetadata.bind(wa);
    wa.getGroupMetadata = async (id: string) => {
      metadataCallsAfterLeave++;
      return origGet(id);
    };
    wa.metadataErrorChats.add(groupId);

    assert.equal(await auth.onParticipantsChanged(groupId, { action: 'remove', participants: [botRef] }), 'left');
    assert.equal(metadataCallsAfterLeave, 0, 'must not query metadata for an already-left group');
    assert.equal(store.getChat(groupId)?.status, 'left');
    assert.equal(store.getChat(groupId)?.statusReason, 'confirmed_unauthorized');

    // 5. Bot kicked directly from an active group by an admin -> marks `left` directly with 0 metadata calls.
    const kickedGroup = '1203630009@g.us';
    wa.groups.set(kickedGroup, [botRef, authRef]);
    assert.equal(await auth.evaluateGroup(kickedGroup), 'active');
    metadataCallsAfterLeave = 0;
    assert.equal(await auth.onParticipantsChanged(kickedGroup, { action: 'remove', participants: [botRef] }), 'left');
    assert.equal(metadataCallsAfterLeave, 0, 'bot self-removal must not query metadata');
    assert.equal(store.getChat(kickedGroup)?.status, 'left');
    assert.equal(store.getChat(kickedGroup)?.statusReason, 'bot_removed');
  });
});
