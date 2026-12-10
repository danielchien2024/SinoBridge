import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyInteraction, explicitResponseLang, resolveResponseLang, type BotIdentity } from '../src/domain/interaction.ts';
import type { InboundMessage } from '../src/domain/types.ts';

const bot: BotIdentity = {
  ids: new Set(['5511900000000@s.whatsapp.net', '999000111@lid']),
  name: 'SinoBridge',
};

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    chatId: '1203630001@g.us',
    chatType: 'group',
    messageId: 'm1',
    sender: { jid: '5511888880000@s.whatsapp.net' },
    timestamp: 1_700_000_000_000,
    kind: 'text',
    text: '',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

describe('domain/interaction', () => {
  it('stays 100% silent on non-trigger group messages', () => {
    const chatter = [
      'Bom dia pessoal!',
      '今天下午三点开会',
      'Alguém viu o SinoBridge hoje?',
      'Isso custa R$ 100!',
      'Pergunta: qual o prazo?',
      'https://example.com/t/123',
      'Muito bom!!',
    ];
    for (const text of chatter) {
      const r = classifyInteraction(msg({ text }), { bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt' });
      assert.equal(r.type, 'none', `unexpected trigger for "${text}"`);
    }
    // Forwarded message containing a slash command in group must not trigger.
    const fwd = classifyInteraction(msg({ text: '/t oi', isForwarded: true }), {
      bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt',
    });
    assert.equal(fwd.type, 'none');
  });

  it('interprets lone mention as contextual explanation of quoted or previous message', () => {
    const quoted = classifyInteraction(
      msg({ text: '@SinoBridge', mentions: ['999000111@lid'], quoted: { messageId: 'q1', text: '差不多' } }),
      { bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt' },
    );
    assert.deepEqual(quoted, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'quoted', waId: 'q1' } });

    const prev = classifyInteraction(msg({ text: '@5511900000000', mentions: ['5511900000000@s.whatsapp.net'] }), {
      bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt',
    });
    assert.deepEqual(prev, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' } });

    // Recognizes custom visible name ICEstente via @ICEstente mention.
    const icestente: BotIdentity = { ids: bot.ids, name: 'ICEstente' };
    const iceMention = classifyInteraction(msg({ text: '@ICEstente explica isso' }), {
      bot: icestente, chatType: 'group', senderIsAdmin: false, dmLang: 'zh',
    });
    assert.deepEqual(iceMention, { type: 'request', intent: 'explain', instruction: 'explica isso', target: { kind: 'previous' } });
  });

  it('respects explicit commands, keywords and continuation replies in groups', () => {
    const tr = classifyInteraction(msg({ text: '/翻译', quoted: { messageId: 'q2' } }), {
      bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt',
    });
    assert.deepEqual(tr, { type: 'request', intent: 'translate', instruction: '', target: { kind: 'quoted', waId: 'q2' } });

    const inlineTr = classifyInteraction(msg({ text: '/t 明天开会' }), {
      bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt',
    });
    assert.deepEqual(inlineTr, { type: 'request', intent: 'translate', instruction: '明天开会', target: { kind: 'self' } });

    const langDirectiveTr = classifyInteraction(msg({ text: '/t em chines' }), {
      bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt',
    });
    assert.deepEqual(langDirectiveTr, { type: 'request', intent: 'translate', instruction: 'em chines', target: { kind: 'previous' } });

    const transcribe = classifyInteraction(msg({ text: '@SinoBridge transcreve isso', quoted: { messageId: 'a1' } }), {
      bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt',
    });
    assert.deepEqual(transcribe, {
      type: 'request',
      intent: 'transcribe',
      instruction: 'transcreve isso',
      target: { kind: 'quoted', waId: 'a1' },
    });

    const explainKw = classifyInteraction(msg({ text: '@SinoBridge 什么意思' }), {
      bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt',
    });
    assert.deepEqual(explainKw, {
      type: 'request',
      intent: 'explain',
      instruction: '什么意思',
      target: { kind: 'previous' },
    });

    const cont = classifyInteraction(
      msg({ text: 'e qual foi o valor?', quoted: { messageId: 'b1', sender: { jid: '999000111@lid' } } }),
      { bot, chatType: 'group', senderIsAdmin: false, dmLang: 'pt' },
    );
    assert.deepEqual(cont, {
      type: 'request',
      intent: 'continue',
      instruction: 'e qual foi o valor?',
      target: { kind: 'quoted', waId: 'b1' },
    });
  });

  it('handles DM forwards, audios, foreign texts and admin commands safely', () => {
    const dmOpts = { bot, chatType: 'direct' as const, senderIsAdmin: true, dmLang: 'pt' as const };

    // Forwarded text starting with /pausar must be treated as content to explain, NOT an admin command!
    const fwdCmd = classifyInteraction(msg({ chatType: 'direct', text: '/pausar teste', isForwarded: true }), dmOpts);
    assert.deepEqual(fwdCmd, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } });

    const dmAudio = classifyInteraction(
      msg({ chatType: 'direct', kind: 'audio', text: '', audio: { seconds: 12, mimeType: 'audio/ogg', mediaRef: 'r1' } }),
      dmOpts,
    );
    assert.deepEqual(dmAudio, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } });

    const dmChinese = classifyInteraction(msg({ chatType: 'direct', text: '这批货什么时候发？' }), dmOpts);
    assert.deepEqual(dmChinese, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } });

    const adminPause = classifyInteraction(msg({ chatType: 'direct', text: '/pausar' }), dmOpts);
    assert.deepEqual(adminPause, { type: 'admin', command: 'pause' });

    const nonAdminPause = classifyInteraction(msg({ chatType: 'direct', text: '/pausar' }), {
      ...dmOpts,
      senderIsAdmin: false,
    });
    assert.equal(nonAdminPause.type, 'request');
  });

  it('resolves response language with explicit directives overriding auto-detection', () => {
    // Explicit output-language directives override the language the prompt was written in.
    assert.equal(explicitResponseLang('responda em chinês por favor'), 'zh');
    assert.equal(explicitResponseLang('traduza para mandarim'), 'zh');
    assert.equal(explicitResponseLang('用葡语解释一下'), 'pt');
    assert.equal(explicitResponseLang('翻译成葡萄牙语'), 'pt');
    assert.equal(explicitResponseLang('请用中文回答'), 'zh');
    // Bare short directives (/t pt, /t zh, /t 中文, /t 葡语) are recognized as explicit directives.
    assert.equal(explicitResponseLang('pt'), 'pt');
    assert.equal(explicitResponseLang('zh'), 'zh');
    assert.equal(explicitResponseLang('中文'), 'zh');
    assert.equal(explicitResponseLang('葡语'), 'pt');

    // Reported speech / metalinguistic questions must NOT override requester language.
    assert.equal(explicitResponseLang('o que ele falou em chinês ontem?'), null);
    assert.equal(explicitResponseLang('como se diz obrigado em chinês?'), null);

    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: 'responda em chinês', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 20, zh: 0 }, targetLang: 'zh' }),
      'zh',
    );
    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: '请用葡语解释', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 0, zh: 20 }, targetLang: 'pt' }),
      'pt',
    );
    assert.equal(
      resolveResponseLang({ intent: 'ask', instruction: 'o que ele falou em chinês?', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'zh' }),
      'pt',
    );
    assert.equal(
      resolveResponseLang({ intent: 'ask', instruction: 'o que é 发票?', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }),
      'pt',
    );
    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'direct', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'zh' }),
      'zh',
    );

    // Group translate/explain without explicit directive prioritizes the OPPOSITE of target content (pt ⇄ zh),
    // even if requester's habitual language or short command verb ("traduz", "翻译一下") matches the target!
    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 1, zh: 9 }, targetLang: 'zh' }),
      'pt',
    );
    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 9, zh: 1 }, targetLang: 'pt' }),
      'zh',
    );
    assert.equal(
      resolveResponseLang({ intent: 'translate', instruction: 'traduz isso', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 9, zh: 0 }, targetLang: 'pt' }),
      'zh',
    );
    assert.equal(
      resolveResponseLang({ intent: 'translate', instruction: '翻译一下', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 0, zh: 9 }, targetLang: 'zh' }),
      'pt',
    );

    // Bilingual or ambiguous group target falls back to context (instruction -> profile -> opposite of contextLang -> dmLang).
    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 1, zh: 9 }, targetLang: 'zh', targetBilingual: true }),
      'zh',
    );
    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: null, targetLang: 'und', contextLang: 'pt' }),
      'zh',
    );
    assert.equal(
      resolveResponseLang({ intent: 'explain', instruction: 'explica isso', chatType: 'group', dmLang: 'zh', requesterProfile: null, targetLang: 'zh', targetBilingual: true }),
      'pt',
    );
  });
});
