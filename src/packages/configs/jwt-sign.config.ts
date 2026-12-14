import { ConfigService } from '@nestjs/config';
import {
  DEFAULT_JWT_ACCESS_EXPIRES_SECONDS,
  DEFAULT_JWT_REFRESH_EXPIRES_SECONDS,
  type JwtTokensConfig,
} from '../helpers';

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Access-token secret from env. Throws instead of falling back to a built-in constant: a public
 * fallback would let anyone mint a valid ADMIN token when the env var is missing.
 */
export function resolveJwtAccessSecret(configService: ConfigService): string {
  const secret =
    configService.get<string>('JWT_ACCESS_SECRET') || configService.get<string>('JWT_SECRET');
  if (!secret) {
    throw new Error('JWT_ACCESS_SECRET (or JWT_SECRET) must be set');
  }
  return secret;
}

export function getJwtTokensConfig(configService: ConfigService): JwtTokensConfig {
  const accessSecret = resolveJwtAccessSecret(configService);
  // no fallback to the access secret: one leaked secret must not mint both token kinds
  const refreshSecret = configService.get<string>('JWT_REFRESH_SECRET');
  if (!refreshSecret) {
    throw new Error('JWT_REFRESH_SECRET must be set');
  }

  const accessExpiresIn = parsePositiveInt(
    configService.get<string>('JWT_ACCESS_EXPIRES_SECONDS'),
    DEFAULT_JWT_ACCESS_EXPIRES_SECONDS,
  );
  const refreshExpiresIn = parsePositiveInt(
    configService.get<string>('JWT_REFRESH_EXPIRES_SECONDS'),
    DEFAULT_JWT_REFRESH_EXPIRES_SECONDS,
  );

  return {
    accessSecret,
    accessExpiresIn,
    refreshSecret,
    refreshExpiresIn,
  };
}

/** Default Nest `JwtModule` — used as defaults; access/refresh still pass explicit options when signing. */
export function getJwtModuleOptionsFromConfig(configService: ConfigService) {
  const { accessSecret, accessExpiresIn } = getJwtTokensConfig(configService);
  return {
    secret: accessSecret,
    signOptions: { expiresIn: accessExpiresIn },
  };
}
