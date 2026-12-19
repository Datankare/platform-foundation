/**
 * platform/auth/account-deletion-word.ts — the word an account with no address types to confirm
 * its deletion (TASK-232, review R2-B N-5)
 *
 * The server compares the typed confirmation with this word exactly
 * (app/api/account/delete/route.ts), and the dialog puts it into its translated label as a value
 * (`screens.account.data.delete_type_word`: "To confirm, type {word}"), so no translation of the
 * label can change the word the server expects. Shared by the route and the dialog; nothing else.
 *
 * @module platform/auth
 */

/** Typed exactly (no case folding, no spaces) by an account that has no address. */
export const ACCOUNT_DELETION_WORD = "DELETE";
