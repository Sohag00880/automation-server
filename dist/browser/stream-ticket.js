import { randomBytes } from "node:crypto";
const tickets = new Map();
export function issueStreamTicket(userId, sessionId, accountId) {
    for (const [key, ticket] of tickets)
        if (ticket.expiresAt <= Date.now())
            tickets.delete(key);
    const token = randomBytes(32).toString("hex");
    tickets.set(token, { userId, sessionId, accountId, expiresAt: Date.now() + 30000 });
    return token;
}
export function consumeStreamTicket(token, accountId) {
    const ticket = tickets.get(token);
    if (!ticket || ticket.accountId !== accountId)
        return null;
    tickets.delete(token);
    return ticket.expiresAt > Date.now() ? ticket : null;
}
