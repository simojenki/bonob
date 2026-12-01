import { either as E } from "fp-ts";
import jwt, { VerifyOptions } from "jsonwebtoken";
import { v4 as uuid } from "uuid";
import { b64Decode, b64Encode } from "./b64";
import { Clock } from "./clock";
import logger from "./logger";

/** A JWT string — used as key in token stores */
export type JwtTokenString = string & { readonly __brand: unique symbol };

/** A UUID key — used as part of JWT signing secret */
export type SmapiKeyString = string & { readonly __brand: unique symbol };

/** Base64-encoded Subsonic credentials */
export type ServiceTokenString = string & { readonly __brand: unique symbol };

export type SmapiFault = { Fault: { faultcode: string; faultstring: string } };
export type SmapiRefreshTokenResultFault = SmapiFault & {
  Fault: {
    detail: {
      refreshAuthTokenResult: { authToken: string; privateKey: string };
    };
  };
};

function isError(thing: any): thing is Error {
  return thing.name && thing.message;
}

export function isSmapiRefreshTokenResultFault(
  fault: SmapiFault
): fault is SmapiRefreshTokenResultFault {
  return (fault.Fault as any).detail?.refreshAuthTokenResult != undefined;
}

export type SmapiToken = {
  token: JwtTokenString;
  key: SmapiKeyString;
};

export interface ToSmapiFault {
  _tag: string;
  toSmapiFault(): SmapiFault
}

export const SMAPI_FAULT_LOGIN_UNAUTHORIZED = {
  Fault: {
    faultcode: "Client.LoginUnauthorized",
    faultstring:
      "Failed to authenticate, try Re-Authorising your account in the sonos app",
  },
};

export const smapiLoginUnauthorized = (faultstring?: string) =>
  faultstring
    ? { Fault: { ...SMAPI_FAULT_LOGIN_UNAUTHORIZED.Fault, faultstring } }
    : SMAPI_FAULT_LOGIN_UNAUTHORIZED;

export const SMAPI_FAULT_SERVICE_UNAVAILABLE = {
  Fault: {
    faultcode: "Server.ServiceUnavailable",
    faultstring: "Upstream music service was not available",
  },
};

export const SMAPI_FAULT_LOGIN_UNSUPPORTED = {
  Fault: {
    faultcode: "Client.LoginUnsupported",
    faultstring: "Missing credentials...",
  },
};

export class MissingLoginTokenError extends Error implements ToSmapiFault {
  _tag = "MissingLoginTokenError";

  constructor() {
    super("Missing Login Token");
  }

  toSmapiFault = () => SMAPI_FAULT_LOGIN_UNSUPPORTED;
}


export class InvalidTokenError extends Error implements ToSmapiFault {
  _tag = "InvalidTokenError";

  constructor(message: string) {
    super(message);
  }

  toSmapiFault = () => SMAPI_FAULT_LOGIN_UNAUTHORIZED;
}

export function isExpiredTokenError(thing: any): thing is ExpiredTokenError {
  return thing._tag == "ExpiredTokenError";
}

export class ExpiredTokenError extends Error implements ToSmapiFault {
  _tag = "ExpiredTokenError";
  serviceToken: ServiceTokenString;
  expiredJwt: JwtTokenString;

  constructor(serviceToken: ServiceTokenString, expiredJwt: JwtTokenString) {
    super("SMAPI token has expired");
    this.serviceToken = serviceToken;
    this.expiredJwt = expiredJwt;
  }

  toSmapiFault = () => ({
    Fault: {
      faultcode: "Client.TokenRefreshRequired",
      faultstring: "Token has expired",
    },
  });
}

export type SmapiAuthTokens = {
  issue: (serviceToken: ServiceTokenString) => SmapiToken;
  verify: (smapiToken: SmapiToken) => E.Either<ToSmapiFault, ServiceTokenString>;
  decodeUnverified: (token: JwtTokenString) => ServiceTokenString | undefined;
};

type TokenExpiredError = {
  name: string;
  message: string;
  expiredAt: number;
};

function isTokenExpiredError(thing: any): thing is TokenExpiredError {
  return thing.name == "TokenExpiredError";
}

export const smapiTokenAsString = (smapiToken: SmapiToken) =>
  b64Encode(
    JSON.stringify({
      token: smapiToken.token,
      key: smapiToken.key,
    })
  );
export const smapiTokenFromString = (smapiTokenString: string): SmapiToken =>
  JSON.parse(b64Decode(smapiTokenString)) as SmapiToken;

export const SMAPI_TOKEN_VERSION = 2;

export type SmapiTokenSecrets = { current: string; previous?: string };

type SecretName = keyof SmapiTokenSecrets;

const usernameFrom = (serviceToken: ServiceTokenString): string => {
  try {
    const decoded = JSON.parse(b64Decode(serviceToken)) as { username?: string };
    return decoded.username ?? "unknown";
  } catch {
    return "unknown";
  }
};

export class JWTSmapiLoginTokens implements SmapiAuthTokens {
  private readonly clock: Clock;
  private readonly secrets: SmapiTokenSecrets;
  private readonly expiresIn: string;
  private readonly version: number;
  private readonly keyGenerator: () => string;

  constructor(
    clock: Clock,
    secrets: SmapiTokenSecrets,
    expiresIn: string,
    keyGenerator: () => string = uuid,
    version: number = SMAPI_TOKEN_VERSION
  ) {
    this.clock = clock;
    this.secrets = secrets;
    this.expiresIn = expiresIn;
    this.version = version;
    this.keyGenerator = keyGenerator;
  }

  private signingKey = (secret: string, key: SmapiKeyString) =>
    secret + this.version + key;

  private verifyWith = (
    smapiToken: SmapiToken,
    secret: string,
    options?: VerifyOptions
  ): E.Either<Error, ServiceTokenString> => {
    try {
      const verified = jwt.verify(
        smapiToken.token,
        this.signingKey(secret, smapiToken.key),
        options
      ) as { serviceToken: ServiceTokenString };
      return E.right(verified.serviceToken);
    } catch (e) {
      return E.left(isError(e) ? e : new Error("Failed to verify token"));
    }
  };

  private expired = (
    smapiToken: SmapiToken,
    secret: string
  ): E.Either<ToSmapiFault, ServiceTokenString> => {
    const verified = this.verifyWith(smapiToken, secret, {
      ignoreExpiration: true,
    });
    return E.isRight(verified)
      ? E.left(new ExpiredTokenError(verified.right, smapiToken.token))
      : E.left(new InvalidTokenError(verified.left.message));
  };

  private logVerified = (
    secretName: SecretName,
    serviceToken: ServiceTokenString
  ) => {
    const message = `verified with ${secretName} secret for user [${usernameFrom(
      serviceToken
    )}]`;
    if (secretName === "current") logger.debug(message);
    else logger.info(message);
  };

  issue = (serviceToken: ServiceTokenString) => {
    const key = this.keyGenerator() as SmapiKeyString;
    return {
      token: jwt.sign(
        { serviceToken, iat: this.clock.now().unix() },
        this.signingKey(this.secrets.current, key),
        { expiresIn: this.expiresIn }
      ) as JwtTokenString,
      key,
    };
  };

  decodeUnverified = (token: JwtTokenString): ServiceTokenString | undefined => {
    try {
      const decoded = jwt.decode(token) as any;
      return decoded?.serviceToken as ServiceTokenString | undefined;
    } catch {
      return undefined;
    }
  };

  verify = (smapiToken: SmapiToken): E.Either<ToSmapiFault, ServiceTokenString> => {
    const attempts: Array<{ name: SecretName; secret: string }> = [
      { name: "current", secret: this.secrets.current },
    ];
    if (this.secrets.previous !== undefined) {
      attempts.push({ name: "previous", secret: this.secrets.previous });
    }

    let firstError: Error | undefined;

    for (const attempt of attempts) {
      const verified = this.verifyWith(smapiToken, attempt.secret);
      if (E.isRight(verified)) {
        this.logVerified(attempt.name, verified.right);
        return verified;
      }
      if (isTokenExpiredError(verified.left)) {
        const expired = this.expired(smapiToken, attempt.secret);
        if (E.isLeft(expired) && isExpiredTokenError(expired.left)) {
          this.logVerified(attempt.name, expired.left.serviceToken);
        }
        return expired;
      }
      firstError = firstError ?? verified.left;
    }

    return E.left(
      new InvalidTokenError(firstError?.message ?? "Failed to verify token")
    );
  };
}
