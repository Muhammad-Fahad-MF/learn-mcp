create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null);

create index "ssoProvider_organizationId_idx" on "ssoProvider" ("organizationId");

create index "ssoProvider_domain_idx" on "ssoProvider" ("domain");
