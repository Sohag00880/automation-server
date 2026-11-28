import { randomBytes } from "node:crypto";

type Ticket = { userId: string; sessionId: string; accountId: string; expiresAt: number };
const tickets = new Map<string, Ticket>();
export function issueStreamTicket(userId: string, sessionId: string, accountId: string) {
  for (const [key, ticket] of tickets) if (ticket.expiresAt <= Date.now()) tickets.delete(key);
  const token = randomBytes(32).toString("hex");
  tickets.set(token, { userId, sessionId, accountId, expiresAt: Date.now() + 30000 });
  return token;
}
export function consumeStreamTicket(token: string, accountId: string) {
  const ticket = tickets.get(token);
  if (!ticket || ticket.accountId !== accountId) return null;
  tickets.delete(token);
  return ticket.expiresAt > Date.now() ? ticket : null;
}
