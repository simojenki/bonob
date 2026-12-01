import { v4 as uuid } from "uuid";
import jwt from "jsonwebtoken";

import {
  ExpiredTokenError,
  InvalidTokenError,
  isSmapiRefreshTokenResultFault,
  JWTSmapiLoginTokens,
  JwtTokenString,
  SmapiKeyString,
  ServiceTokenString,
  smapiTokenAsString,
  smapiTokenFromString,
  SMAPI_TOKEN_VERSION,
} from "../src/smapi_auth";
import { either as E } from "fp-ts";
import { FixedClock } from "../src/clock";
import dayjs from "dayjs";
import { b64Encode } from "../src/b64";
import logger from "../src/logger";

describe("smapiTokenAsString", () => {
  it("can round trip token to and from string", () => {
    const smapiToken = { token: uuid() as JwtTokenString, key: uuid() as SmapiKeyString, someOtherStuff: 'this needs to be explicitly ignored' };
    const asString = smapiTokenAsString(smapiToken)

    expect(asString).toEqual(b64Encode(JSON.stringify({
      token: smapiToken.token,
      key: smapiToken.key,
    })));
    expect(smapiTokenFromString(asString)).toEqual({
      token: smapiToken.token,
      key: smapiToken.key
    });
  });
});

describe("isSmapiRefreshTokenResultFault", () => {
  it("should return true for a refreshAuthTokenResult fault", () => {
    const faultWithRefreshAuthToken = {
      Fault: {
        faultcode: "",
        faultstring: "",
        detail: {
          refreshAuthTokenResult: {
            authToken: "x",
            privateKey: "x",
          },
        },
      },
    };
    expect(isSmapiRefreshTokenResultFault(faultWithRefreshAuthToken)).toEqual(
      true
    );
  });

  it("should return false when is not a refreshAuthTokenResult", () => {
    expect(isSmapiRefreshTokenResultFault({ Fault: { faultcode: "", faultstring:" " }})).toEqual(
      false
    );
  });
});

describe("auth", () => {
  describe("JWTSmapiLoginTokens", () => {
    const clock = new FixedClock(dayjs());

    const expiresIn = "1h";
    const secret = `secret-${uuid()}`;
    const key = uuid();
    const smapiLoginTokens = new JWTSmapiLoginTokens(clock, { current: secret }, expiresIn, () => key);

    describe("issuing a new token", () => {
      it("should issue a token that can then be verified", () => {
        const serviceToken = `service-token-${uuid()}`;

        const smapiToken = smapiLoginTokens.issue(serviceToken as ServiceTokenString);

        const expected = jwt.sign(
          {
            serviceToken,
            iat: clock.now().unix(),
          },
          secret + SMAPI_TOKEN_VERSION + key,
          { expiresIn }
        );

        expect(smapiToken.token).toEqual(expected);
        expect(smapiToken.token).not.toContain(serviceToken);
        expect(smapiToken.token).not.toContain(secret);
        expect(smapiToken.token).not.toContain(":");

        const roundTripped = smapiLoginTokens.verify(smapiToken);

        expect(roundTripped).toEqual(E.right(serviceToken));
      });
    });

    describe("when verifying the token fails", () => {
      describe("due to the version changing", () => {
        it("should return an error", () => {
          const authToken = uuid();

          const vXSmapiTokens = new JWTSmapiLoginTokens(
            clock,
            { current: secret },
            expiresIn,
            uuid,
            SMAPI_TOKEN_VERSION
          );

          const vXPlus1SmapiTokens = new JWTSmapiLoginTokens(
            clock,
            { current: secret },
            expiresIn,
            () => uuid(),
            SMAPI_TOKEN_VERSION + 1
          );

          const v1Token = vXSmapiTokens.issue(authToken as ServiceTokenString);
          expect(vXSmapiTokens.verify(v1Token)).toEqual(E.right(authToken));

          const result = vXPlus1SmapiTokens.verify(v1Token);
          expect(result).toEqual(
            E.left(new InvalidTokenError("invalid signature"))
          );
        });
      });
      
      describe("due to secret changing", () => {
        it("should return an error", () => {
          const authToken = uuid();

          const smapiToken = new JWTSmapiLoginTokens(
            clock,
            { current: "A different secret" },
            expiresIn
          ).issue(authToken as ServiceTokenString);

          const result = smapiLoginTokens.verify(smapiToken);
          expect(result).toEqual(
            E.left(new InvalidTokenError("invalid signature"))
          );
        });
      });

      describe("due to key changing", () => {
        it("should return an error", () => {
          const authToken = uuid();

          const smapiToken = smapiLoginTokens.issue(authToken as ServiceTokenString);

          const result = smapiLoginTokens.verify({
            ...smapiToken,
            key: "some other key" as SmapiKeyString,
          });
          expect(result).toEqual(
            E.left(new InvalidTokenError("invalid signature"))
          );
        });
      });
    });

    describe("when the token has expired", () => {
      it("should return an ExpiredTokenError, with the authToken", () => {
        const authToken = uuid();
        const now = dayjs();
        const tokenIssuedAt = now.subtract(31, "seconds");

        const tokensWith30SecondExpiry = new JWTSmapiLoginTokens(
          clock,
          { current: uuid() },
          "30s"
        );

        clock.time = tokenIssuedAt;
        const expiredToken = tokensWith30SecondExpiry.issue(authToken as ServiceTokenString);

        clock.time = now;

        const result = tokensWith30SecondExpiry.verify(expiredToken);
        expect(result).toEqual(
          E.left(
            new ExpiredTokenError(
              authToken as ServiceTokenString,
              expiredToken.token
            )
          )
        );
      });
    });

    describe("with a previous secret", () => {
      const current = `current-${uuid()}`;
      const previous = `previous-${uuid()}`;
      const rotated = new JWTSmapiLoginTokens(clock, { current, previous }, expiresIn);
      const issuedUnder = (secret: string) =>
        new JWTSmapiLoginTokens(clock, { current: secret }, expiresIn);

      let debug: jest.SpyInstance;
      let info: jest.SpyInstance;

      beforeEach(() => {
        debug = jest.spyOn(logger, "debug").mockImplementation(() => logger);
        info = jest.spyOn(logger, "info").mockImplementation(() => logger);
      });

      afterEach(() => {
        jest.restoreAllMocks();
      });

      it("should verify a token signed with the current secret and log the current secret", () => {
        const serviceToken = uuid() as ServiceTokenString;

        const result = rotated.verify(issuedUnder(current).issue(serviceToken));

        expect(result).toEqual(E.right(serviceToken));
        expect(debug).toHaveBeenCalledWith(
          expect.stringContaining("verified with current secret")
        );
        expect(info).not.toHaveBeenCalledWith(
          expect.stringContaining("verified with previous secret")
        );
      });

      it("should verify a token signed with the previous secret and log the previous secret", () => {
        const username = `user-${uuid()}`;
        const serviceToken = b64Encode(
          JSON.stringify({ username, password: uuid() })
        ) as ServiceTokenString;

        const result = rotated.verify(issuedUnder(previous).issue(serviceToken));

        expect(result).toEqual(E.right(serviceToken));
        expect(info).toHaveBeenCalledWith(
          `verified with previous secret for user [${username}]`
        );
      });

      it("should return an ExpiredTokenError for an expired token signed with the previous secret", () => {
        const serviceToken = uuid() as ServiceTokenString;
        const now = dayjs();
        const expiryClock = new FixedClock(now.subtract(31, "seconds"));
        const expiredToken = new JWTSmapiLoginTokens(
          expiryClock,
          { current: previous },
          "30s"
        ).issue(serviceToken);
        expiryClock.time = now;

        const result = new JWTSmapiLoginTokens(
          expiryClock,
          { current, previous },
          "30s"
        ).verify(expiredToken);

        expect(result).toEqual(
          E.left(new ExpiredTokenError(serviceToken, expiredToken.token))
        );
        expect(info).toHaveBeenCalledWith(
          expect.stringContaining("verified with previous secret")
        );
      });

      it("should refuse a token signed with neither secret, expired or not", () => {
        const unrelated = `unrelated-${uuid()}`;
        const now = dayjs();
        const expiryClock = new FixedClock(now.subtract(31, "seconds"));
        const expiredToken = new JWTSmapiLoginTokens(
          expiryClock,
          { current: unrelated },
          "30s"
        ).issue(uuid() as ServiceTokenString);
        expiryClock.time = now;
        const verifier = new JWTSmapiLoginTokens(
          expiryClock,
          { current, previous },
          "30s"
        );

        expect(rotated.verify(issuedUnder(unrelated).issue(uuid() as ServiceTokenString))).toEqual(
          E.left(new InvalidTokenError("invalid signature"))
        );
        expect(verifier.verify(expiredToken)).toEqual(
          E.left(new InvalidTokenError("invalid signature"))
        );
      });

      it("should sign new tokens with the current secret", () => {
        const serviceToken = uuid() as ServiceTokenString;

        const result = issuedUnder(current).verify(rotated.issue(serviceToken));

        expect(result).toEqual(E.right(serviceToken));
      });
    });
  });
});
