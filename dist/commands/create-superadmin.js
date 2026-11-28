import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";
import { pool } from "../config/database.js";
import { migrate } from "../db/migrate.js";
import { hashPassword, normalizeUsername, validPassword } from "../utils/password.js";
try {
    const { values } = parseArgs({ options: { username: { type: "string" }, password: { type: "string" } } });
    let usernameInput = values.username;
    let password = values.password;
    if (!usernameInput || !password) {
        const input = createInterface({ input: process.stdin, output: process.stdout });
        try {
            usernameInput ??= await input.question("Username: ");
            password ??= await input.question("Initial password (visible): ");
        }
        finally {
            input.close();
        }
    }
    const username = normalizeUsername(usernameInput);
    if (!username)
        throw new Error("Username must be 3-40 characters: letters, numbers, underscore, dot or hyphen.");
    if (!validPassword(password))
        throw new Error("Password must be 8-128 characters.");
    await migrate();
    await pool.query("INSERT INTO users (id, username, password_hash, role) VALUES ($1, $2, $3, 'superadmin')", [randomUUID(), username, await hashPassword(password)]);
    console.log(`Superadmin '${username}' created. Log in at http://localhost:3000/login`);
}
catch (error) {
    console.error(error.code === "23505" ? "Username already exists; no account was changed." : error instanceof Error ? error.message : "Could not create superadmin.");
    process.exitCode = 1;
}
finally {
    await pool.end();
}
