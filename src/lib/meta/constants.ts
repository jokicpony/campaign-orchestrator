/**
 * Meta Graph API version — single source of truth for all server routes
 * and the shared client library.
 *
 * v25.0 (released Feb 18, 2026); its expiry is not yet announced. v26.0
 * shipped Jul 29, 2026, and several of its changes apply to all versions
 * from Oct 27, 2026.
 * Keep this aligned with https://developers.facebook.com/docs/graph-api/changelog/versions/
 * and with GRAPH_API_VERSION in functions/transcode-and-upload/src/index.ts.
 */
export const GRAPH_API_VERSION = 'v25.0';
export const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
export const FACEBOOK_OAUTH_DIALOG_BASE = `https://www.facebook.com/${GRAPH_API_VERSION}/dialog/oauth`;
