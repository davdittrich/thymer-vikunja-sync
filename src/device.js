// @ts-check
// What the plugin and its settings screen both need: the token stored on this device, the one redaction of a message,
// and the timeout of a UI call (moved out of plugin.js, thymer-todo-uyzi).

import { PLUGIN_ID, redact } from "./engine.js";

/** @typedef {{ baseUrl: string, token: string }} Auth */

export const AUTH_KEY = `${PLUGIN_ID}.auth`;
const UI_TIMEOUT_MS = 15_000; // Q13: a UI call that never answers must not stall the plugin
export const NO_TOKEN = "Set the server address and token in the settings first.";
export const ADDRESS_DIFFERS = "The shared server address differs from the one your token is bound to. Enter the token again and save to confirm it on this device.";

/** @param {unknown} e @returns {string} */
export const describe = (e) => (e && typeof e === "object" && "message" in e ? String(e.message) : String(e));

/**
 * @template T
 * @param {Promise<T> | T} p @param {string} what @returns {Promise<T>}
 */
export function withTimeout(p, what) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: no answer in ${UI_TIMEOUT_MS / 1000} s`)), UI_TIMEOUT_MS);
    Promise.resolve(p).then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/** @returns {Auth | null} The token and the address it is bound to; device storage only. */
export function readAuth() {
  try {
    const a = JSON.parse(localStorage.getItem(AUTH_KEY) ?? "null");
    return a && typeof a.baseUrl === "string" && typeof a.token === "string" && a.token ? { baseUrl: a.baseUrl, token: a.token } : null;
  } catch {
    return null;
  }
}

/** Deletes the stored token: the settings' Clear token button. */
export const clearAuth = () => localStorage.removeItem(AUTH_KEY);

/** The one place a message loses the token before it reaches the status bar or a toaster. @param {string} text */
export function redactText(text) {
  return redact(text, readAuth()?.token);
}
