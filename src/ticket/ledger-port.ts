/** The ticket ledger port over the ledger file (ledger.ts). Each move is one atomic save. */
import type { TicketLedgerPort } from '../ports/ticket.ts';
import { moveTicket, updateLedger } from './ledger.ts';

export function fileLedgerPort(path: string, now: () => Date): TicketLedgerPort {
  return {
    async move(ticketId, to, note) {
      await updateLedger(path, (ledger) => moveTicket(ledger, ticketId, to, now().toISOString(), note));
    },
  };
}
