import jwt from "jsonwebtoken";
import "dotenv/config";

function secret(): string {
  const value = process.env.JWT_SECRET;
  if (!value || value.length < 32 || value.startsWith("replace-with-")) {
    throw new Error("Set JWT_SECRET to a random secret of at least 32 characters");
  }
  return value;
}

export function signAccessToken(userId: string, sessionId: string): string {
  return jwt.sign({}, secret(), {
    subject: userId,
    jwtid: sessionId,
    expiresIn: "1h",
    algorithm: "HS256",
    issuer: "browser-automation-server",
    audience: "browser-automation-client",
  });
}

export function verifyAccessToken(token: string): { userId: string; sessionId: string } {
  const payload = jwt.verify(token, secret(), {
    algorithms: ["HS256"],
    issuer: "browser-automation-server",
    audience: "browser-automation-client",
  });
  if (typeof payload === "string" || !payload.sub || !payload.jti) {
    throw new Error("Invalid token subject");
  }
  return { userId: payload.sub, sessionId: payload.jti };
}
