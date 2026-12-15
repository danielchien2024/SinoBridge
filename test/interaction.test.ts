import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyInteraction, resolveResponseLang, type BotIdentity } from '../src/domain/interaction.ts';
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
      const r = classifyInteraction(msg({ text }), { bot, chatType: 'group', senderIsAdmin: false });
      assert.equal(r.type, 'none', `unexpected trigger for "${text}"`);
    }
    const fwd = classifyInteraction(msg({ text: '/t oi', isForwarded: true }), {
      bot, chatType: 'group', senderIsAdmin: false,
    });
    assert.equal(fwd.type, 'none');
  });

  it('interprets lone mention as contextual explanation and delegates natural-language mentions directly to Gemini', () => {
    const quoted = classifyInteraction(
      msg({ text: '@SinoBridge', mentions: ['999000111@lid'], quoted: { messageId: 'q1', text: '差不多' } }),
      { bot, chatType: 'group', senderIsAdmin: false },
    );
    assert.deepEqual(quoted, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'quoted', waId: 'q1' } });

    const prev = classifyInteraction(msg({ text: '@5511900000000', mentions: ['5511900000000@s.whatsapp.net'] }), {
      bot, chatType: 'group', senderIsAdmin: false,
    });
    assert.deepEqual(prev, { type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' } });

    // Recognizes ICEstente via @ICEstente mention and passes natural-language instructions ("traduza pro ICE") directly to Gemini.
    const icestente: BotIdentity = { ids: bot.ids, name: 'ICEstente' };
    const natural = classifyInteraction(msg({ text: '@ICEstente traduza pro ICE', quoted: { messageId: 'q2' } }), {
      bot: icestente, chatType: 'group', senderIsAdmin: false,
    });
    assert.deepEqual(natural, { type: 'request', intent: 'ask', instruction: 'traduza pro ICE', target: { kind: 'quoted', waId: 'q2' } });
  });

  it('handles slash commands and continuation replies in groups', () => {
    assert.deepEqual(
      classifyInteraction(msg({ text: '/翻译', quoted: { messageId: 'q2' } }), { bot, chatType: 'group', senderIsAdmin: false }),
      { type: 'request', intent: 'translate', instruction: '', target: { kind: 'quoted', waId: 'q2' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: '/t 明天开会' }), { bot, chatType: 'group', senderIsAdmin: false }),
      { type: 'request', intent: 'translate', instruction: '明天开会', target: { kind: 'self' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: '/transcrever', quoted: { messageId: 'a1' } }), { bot, chatType: 'group', senderIsAdmin: false }),
      { type: 'request', intent: 'transcribe', instruction: '', target: { kind: 'quoted', waId: 'a1' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: 'e qual foi o valor?', quoted: { messageId: 'b1', sender: { jid: '999000111@lid' } } }), {
        bot, chatType: 'group', senderIsAdmin: false,
      }),
      { type: 'request', intent: 'continue', instruction: 'e qual foi o valor?', target: { kind: 'quoted', waId: 'b1' } },
    );
  });

  it('handles DM forwards (text->translate, audio->explain), natural instructions in any language, lone mentions and admin commands safely', () => {
    const dmOpts = { bot, chatType: 'direct' as const, senderIsAdmin: true };

    // Forwarded text -> direct translation (never triggers admin commands even if text starts with /pausar).
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '/pausar teste', isForwarded: true }), dmOpts), {
      type: 'request', intent: 'translate', instruction: '', target: { kind: 'self' },
    });
    // Forwarded or direct audio -> brief contextual explanation.
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', kind: 'audio', text: '', audio: { seconds: 12, mimeType: 'audio/ogg', mediaRef: 'r1' }, isForwarded: true }), dmOpts),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', kind: 'audio', text: '', audio: { seconds: 12, mimeType: 'audio/ogg', mediaRef: 'r1' } }), dmOpts),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } },
    );
    // Non-forwarded text in ANY language preserves instruction for Gemini (never hijacked into target=self explain).
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: 'Me explique melhor o último áudio' }), dmOpts), {
      type: 'request', intent: 'ask', instruction: 'Me explique melhor o último áudio', target: { kind: 'none' },
    });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '这批货什么时候发？' }), dmOpts), {
      type: 'request', intent: 'ask', instruction: '这批货什么时候发？', target: { kind: 'none' },
    });
    // Lone @mention in DM targets previous message; unquoted /transcrever also targets previous audio.
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '@SinoBridge', mentions: ['999000111@lid'] }), dmOpts), {
      type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' },
    });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '/transcrever' }), dmOpts), {
      type: 'request', intent: 'transcribe', instruction: '', target: { kind: 'previous' },
    });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '/pausar' }), dmOpts), { type: 'admin', command: 'pause' });
    assert.equal(classifyInteraction(msg({ chatType: 'direct', text: '/pausar' }), { ...dmOpts, senderIsAdmin: false }).type, 'request');

    // Lone stickers in DM (normal or forwarded) without text or quote are ignored silently.
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', text: '' }), dmOpts), { type: 'none' });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', text: '', isForwarded: true }), dmOpts), { type: 'none' });
    // Sticker quoting a message still targets the quoted message.
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', text: '', quoted: { messageId: 'q_s1' } }), dmOpts),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'quoted', waId: 'q_s1' } },
    );
  });

  it('resolves default response language simply (opposite for group translate/lone mention, requester/instruction for questions, dmLang for DM)', () => {
    // Group bare @mention or /t flips to the opposite of target language (pt ⇄ zh).
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }), 'pt');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: '明天开会', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }), 'pt');

    // Questions / natural-language instructions default to instruction language or requester's predominant language.
    assert.equal(resolveResponseLang({ intent: 'ask', instruction: 'o que ele falou em chinês?', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'zh' }), 'pt');
    assert.equal(resolveResponseLang({ intent: 'ask', instruction: '没听懂', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 1, zh: 9 }, targetLang: 'und' }), 'zh');

    // Direct chats default to dmLang (or instruction language when written natively; inline `/t <text>` flips).
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'direct', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: 'Bom dia', chatType: 'direct', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
  });
});
