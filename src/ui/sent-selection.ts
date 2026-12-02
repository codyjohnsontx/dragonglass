import type { ContextChoice } from '../agent/context';
import type { StoredMessage } from '../persistence/conversation';
import type { ActiveContext } from '../vault/port';

/** The selection that went out with the last message, so the composer does not attach it twice. */
export interface SentSelection {
	path: string | null;
	text: string;
}

/** The selection a send of `choice` carries, if any. */
export function chosenSelection(choice: ContextChoice): SentSelection | null {
	return choice.includeSelection && choice.active.selection ? { path: choice.active.path, text: choice.active.selection } : null;
}

/** Whether `active` still holds the selection that went out with the last message. */
export function selectionAlreadySent(sent: SentSelection | null, active: ActiveContext): boolean {
	return sent !== null && sent.text === active.selection && sent.path === active.path;
}

/**
 * The selection to remember as sent once a send of `choice` has run, given the
 * messages it added. Only a send that put a user message in the conversation
 * carried the selection; one refused before that, such as with no model
 * selected, leaves `prior`, so the retry includes the selection again.
 */
export function sentSelectionAfter(prior: SentSelection | null, choice: ContextChoice, added: readonly StoredMessage[]): SentSelection | null {
	const chosen = chosenSelection(choice);
	return chosen && added.some((m) => m.role === 'user') ? chosen : prior;
}
