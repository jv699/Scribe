/**
 * The web app's record types. Every record a user stores carries these names,
 * so changing them later means migrating users' data.
 *
 * PROVISIONAL: reverse-DNS of the test account's handle, for the proof of
 * concept. Replace with a domain the owner controls before real users.
 */
export const NSID = "social.bsky.scribetest";

/** The Space type: one private Space per account (`literal:self`). */
export const SPACE_TYPE = `${NSID}.space` as const;
/** The record type for files and folder markers. */
export const FILE_COLLECTION = `${NSID}.file` as const;

/**
 * The OAuth scope the app asks for. `manage=create` lets the first sign-in
 * create the Space, `manage=delete` is for "Delete everything". A changed scope
 * reaches a user only at their next sign-in.
 */
export const OAUTH_SCOPE = `atproto blob:*/* space:${SPACE_TYPE}?collection=${FILE_COLLECTION}&manage=create&manage=delete`;

/** Text up to this many UTF-8 bytes is stored in the record; anything larger goes in a blob. */
export const INLINE_TEXT_LIMIT = 256 * 1024;
