import { HttpError } from '../lib/httpError.js';
import { withImages } from './ai.js';

const MAX_IMAGE_URL_LENGTH = 2048;
const DAY_MINUTES = 24 * 60;

/**
 * Clave de caché que da la extensión para contenido que cambia aunque sea lo
 * mismo (un tuit: me gusta, respuestas nuevas…). Solo se admite "tweet:<id>".
 */
function validCacheId(cacheId) {
  if (cacheId === undefined || cacheId === null) return null;
  if (typeof cacheId !== 'string' || !/^tweet:\d{1,25}$/.test(cacheId)) {
    throw new HttpError(400, 'INVALID_CACHE_ID', 'El identificador de caché no es válido.');
  }
  return cacheId;
}

/** Valida las URLs de imágenes que acompañan a un mensaje (solo https). */
export function validImages(images, maxImages) {
  if (images === undefined || images === null) return [];
  if (!Array.isArray(images) || images.length > maxImages) {
    throw new HttpError(400, 'INVALID_IMAGES', `Se admiten como máximo ${maxImages} imágenes por mensaje.`);
  }
  return images.map((value) => {
    let url;
    try {
      url = typeof value === 'string' && value.length <= MAX_IMAGE_URL_LENGTH ? new URL(value) : null;
    } catch {
      url = null;
    }
    if (url?.protocol !== 'https:') throw new HttpError(400, 'INVALID_IMAGES', 'Alguna imagen no tiene una URL https válida.');
    return url.href;
  });
}

/**
 * Mensajes que se envían al proveedor: el primero (normalmente el artículo o
 * el texto seleccionado) y los últimos `maxMessages`. Evita que el coste crezca
 * sin límite en conversaciones largas.
 */
export function trimHistory(messages, maxMessages) {
  if (messages.length <= maxMessages + 1) return messages;
  return [messages[0], ...messages.slice(-maxMessages)];
}

export function createConversationService({ ai, chatStore, limits, retention, costs }) {
  return {
    /**
     * Añade `prompt` a la conversación `chatId`, pide respuesta y devuelve el historial.
     * `images` (URLs https) solo se envían al proveedor en este mensaje; no se guardan.
     * `cacheId` ("tweet:<id>"): el primer mensaje se reutiliza por ese id durante
     * `retention.tweetCacheTtlMinutes` en lugar de por el texto exacto.
     */
    async reply({ chatId, installId, prompt, images, cacheId }) {
      if (typeof chatId !== 'string' || !chatId || chatId.length > 100) {
        throw new HttpError(400, 'INVALID_CHAT', 'Falta el identificador de la conversación.');
      }
      if (typeof prompt !== 'string' || !prompt.trim()) {
        throw new HttpError(400, 'INVALID_PROMPT', 'El mensaje está vacío.');
      }
      if (prompt.length > limits.maxPromptChars) {
        throw new HttpError(413, 'PROMPT_TOO_LONG', 'El texto es demasiado largo para procesarlo.');
      }

      const imageUrls = validImages(images, limits.maxImages ?? 4);
      const contentId = validCacheId(cacheId);
      const sentImages = ai.supportsImages ? imageUrls : [];

      const history = chatStore.getMessages(chatId, installId);
      const isFirstMessage = history.length === 0;
      const userMessage = { role: 'user', content: prompt };

      // Los primeros mensajes (resumir un artículo, traducir un texto) se repiten
      // mucho entre usuarios: se reutiliza la respuesta si ya se pidió antes.
      let cacheKey = null;
      let cacheTtlDays = retention.responseCacheTtlDays;
      if (isFirstMessage && contentId) {
        cacheTtlDays = (retention.tweetCacheTtlMinutes ?? 60) / DAY_MINUTES;
        if (cacheTtlDays > 0) cacheKey = chatStore.cacheKey(ai.providerName, ai.model, `id\u0000${contentId}`);
      } else if (isFirstMessage) {
        const cacheInput = sentImages.length ? `${prompt}\u0000${sentImages.join('\n')}` : prompt;
        cacheKey = chatStore.cacheKey(ai.providerName, ai.model, cacheInput);
      }
      let reply = cacheKey ? chatStore.getCachedReply(cacheKey, cacheTtlDays) : null;
      const meta = { installId, chatId, kind: 'prompt' };

      if (reply) {
        // Respuesta reutilizada: no cuesta tokens, pero se anota para ver el ahorro.
        costs?.record({ ...meta, provider: ai.providerName, model: ai.model, fromCache: true });
      } else {
        const messages = trimHistory([...history, userMessage], limits.maxChatMessages);
        messages[messages.length - 1] = withImages(userMessage, sentImages);
        reply = await ai.chat(messages, undefined, meta);
        if (cacheKey) chatStore.cacheReply(cacheKey, reply);
      }

      // Se guarda la pareja pregunta/respuesta solo cuando hay respuesta,
      // así un error no deja mensajes de usuario huérfanos en el historial.
      chatStore.addMessage(chatId, installId, userMessage);
      return chatStore.addMessage(chatId, installId, { role: 'assistant', content: reply });
    },
  };
}
