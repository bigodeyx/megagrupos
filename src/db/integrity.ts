import type { Pool, PoolClient } from "pg";

/** A pool or a single client (so a test can inspect an uncommitted change). */
type Queryable = Pool | PoolClient;

/**
 * Security snapshot of a database, compared against the committed manifest
 * (db/schema-manifest.json). It records what the application roles must never be able to change:
 * who owns what, who may do what, which triggers exist and are enabled, the body of every function,
 * the constraints and the role attributes. Read-only: nothing here writes to the database.
 *
 * The owner of the objects (whoever runs the migrations: megagrupos_migrator locally, a service
 * superuser in CI) is written as "OWNER", so the manifest is the same in every environment.
 */
export interface RelationSnapshot {
  kind: "table" | "view" | "sequence";
  owner: string;
  options: string[];
  rowSecurity: boolean;
  /** "grantee:PRIVILEGE" and "grantee:PRIVILEGE(column)", sorted. The owner's own rights are omitted. */
  acl: string[];
}

export interface FunctionSnapshot {
  owner: string;
  securityDefiner: boolean;
  config: string[];
  bodyHash: string;
  /** "grantee:EXECUTE", sorted. Written as "PUBLIC:EXECUTE" when the default (open) applies. */
  acl: string[];
}

export interface RoleSnapshot {
  superuser: boolean;
  createDb: boolean;
  createRole: boolean;
  replication: boolean;
  bypassRls: boolean;
  inherit: boolean;
}

export interface SchemaSnapshot {
  formatVersion: 1;
  relations: Record<string, RelationSnapshot>;
  functions: Record<string, FunctionSnapshot>;
  /** "table.name | enabled | definition", sorted. */
  triggers: string[];
  /** "table.name | definition", sorted. */
  constraints: string[];
  roles: Record<string, RoleSnapshot>;
  schemaAcl: string[];
  databasePublicPrivileges: string[];
  /**
   * "permission | status | policy flags", sorted: the reserved/enabled state of every catalogued
   * permission. A permission is enabled only by a reviewed migration that also ships its operation
   * (S4+), so an enabled permission the manifest does not list is a divergence, never a setting.
   */
  permissions: string[];
}

export const MANAGED_ROLES = [
  "megagrupos_definer",
  "megagrupos_app_public",
  "megagrupos_app_admin",
  "megagrupos_auth_verifier",
  "megagrupos_chain_exporter",
] as const;

const GRANTEE = `CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END`;

export async function collectSnapshot(pool: Queryable): Promise<SchemaSnapshot> {
  const owner = (
    await pool.query<{ owner: string }>(
      `SELECT pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'communities'`,
    )
  ).rows[0]?.owner;
  if (!owner) throw new Error("the catalog tables do not exist: run the migrations first");
  const who = (name: string) => (name === owner ? "OWNER" : name);

  const relations: Record<string, RelationSnapshot> = {};
  const relationRows = await pool.query<{
    relname: string;
    relkind: string;
    owner: string;
    options: string[] | null;
    relrowsecurity: boolean;
  }>(
    `SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner, c.reloptions AS options,
            c.relrowsecurity
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'S')
      ORDER BY c.relname`,
  );
  for (const row of relationRows.rows) {
    relations[row.relname] = {
      kind: row.relkind === "r" ? "table" : row.relkind === "v" ? "view" : "sequence",
      owner: who(row.owner),
      options: [...(row.options ?? [])].sort(),
      rowSecurity: row.relrowsecurity,
      acl: [],
    };
  }
  const tableAcl = await pool.query<{ relname: string; grantee: string; privilege: string }>(
    `SELECT c.relname, ${GRANTEE} AS grantee, a.privilege_type AS privilege
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v', 'S')`,
  );
  for (const row of tableAcl.rows) {
    if (row.grantee === owner) continue;
    relations[row.relname]?.acl.push(`${who(row.grantee)}:${row.privilege}`);
  }
  const columnAcl = await pool.query<{
    relname: string;
    attname: string;
    grantee: string;
    privilege: string;
  }>(
    `SELECT c.relname, t.attname, ${GRANTEE} AS grantee, a.privilege_type AS privilege
       FROM pg_attribute t
       JOIN pg_class c ON c.oid = t.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL aclexplode(t.attacl) a
      WHERE n.nspname = 'public' AND t.attnum > 0 AND NOT t.attisdropped`,
  );
  for (const row of columnAcl.rows) {
    if (row.grantee === owner) continue;
    relations[row.relname]?.acl.push(`${who(row.grantee)}:${row.privilege}(${row.attname})`);
  }
  for (const relation of Object.values(relations)) relation.acl.sort();

  const functions: Record<string, FunctionSnapshot> = {};
  const functionRows = await pool.query<{
    signature: string;
    owner: string;
    secdef: boolean;
    config: string[] | null;
    body_hash: string;
    acl: string[];
  }>(
    `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature,
            pg_get_userbyid(p.proowner) AS owner,
            p.prosecdef AS secdef,
            p.proconfig AS config,
            md5(p.prosrc) AS body_hash,
            CASE WHEN p.proacl IS NULL THEN ARRAY['PUBLIC:EXECUTE']
                 ELSE ARRAY(
                   SELECT ${GRANTEE} || ':' || a.privilege_type
                     FROM aclexplode(p.proacl) a
                    WHERE a.grantee <> p.proowner)
            END AS acl
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1`,
  );
  for (const row of functionRows.rows) {
    functions[row.signature] = {
      owner: who(row.owner),
      securityDefiner: row.secdef,
      config: [...(row.config ?? [])].sort(),
      bodyHash: row.body_hash,
      acl: row.acl.map((entry) => entry.replace(`${owner}:`, "OWNER:")).sort(),
    };
  }

  const triggers = (
    await pool.query<{ line: string }>(
      `SELECT c.relname || '.' || t.tgname || ' | ' || t.tgenabled::text || ' | ' || pg_get_triggerdef(t.oid) AS line
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal
        ORDER BY 1`,
    )
  ).rows.map((row) => row.line);

  const constraints = (
    await pool.query<{ line: string }>(
      `SELECT c.relname || '.' || k.conname || ' | ' || pg_get_constraintdef(k.oid) AS line
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
        ORDER BY 1`,
    )
  ).rows.map((row) => row.line);

  const roles: Record<string, RoleSnapshot> = {};
  const roleRows = await pool.query<{
    rolname: string;
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolreplication: boolean;
    rolbypassrls: boolean;
    rolinherit: boolean;
  }>(
    `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
       FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`,
    [[...MANAGED_ROLES]],
  );
  for (const row of roleRows.rows) {
    roles[row.rolname] = {
      superuser: row.rolsuper,
      createDb: row.rolcreatedb,
      createRole: row.rolcreaterole,
      replication: row.rolreplication,
      bypassRls: row.rolbypassrls,
      inherit: row.rolinherit,
    };
  }

  const schemaAcl = (
    await pool.query<{ entry: string }>(
      `SELECT ${GRANTEE} || ':' || a.privilege_type AS entry
         FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
        WHERE n.nspname = 'public'`,
    )
  ).rows
    .map((row) => row.entry)
    .filter((entry) => !entry.startsWith(`${owner}:`) && !entry.startsWith("pg_database_owner:"))
    .sort();

  const databasePublicPrivileges = (
    await pool.query<{ privilege: string }>(
      `SELECT a.privilege_type AS privilege
         FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
        WHERE d.datname = current_database() AND a.grantee = 0`,
    )
  ).rows
    .map((row) => row.privilege)
    .sort();

  const permissionsExist = (
    await pool.query<{ t: string | null }>(
      "SELECT to_regclass('public.rbac_permissions')::text AS t",
    )
  ).rows[0]?.t;
  const permissions = permissionsExist
    ? (
        await pool.query<{ line: string }>(
          `SELECT permission || ' | ' || status || ' | sensitive=' || sensitive || ' two=' || needs_two_people || ' global=' || global_ok || ' moderation=' || moderation || ' read_only=' || read_only || ' assignable=' || assignable || ' reauth=' || reauth_seconds AS line FROM rbac_permissions`,
        )
      ).rows
        .map((row) => row.line)
        .sort()
    : [];

  return {
    formatVersion: 1,
    relations,
    functions,
    triggers,
    constraints,
    roles,
    schemaAcl,
    databasePublicPrivileges,
    permissions,
  };
}

/** Rule checks that do not depend on the manifest (an old manifest cannot excuse them). */
export async function checkRules(pool: Queryable): Promise<string[]> {
  const problems: string[] = [];
  const definerLogin = await pool.query<{ rolcanlogin: boolean }>(
    "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'megagrupos_definer'",
  );
  if (definerLogin.rows[0]?.rolcanlogin) problems.push("megagrupos_definer must be NOLOGIN");

  const owned = await pool.query<{ kind: string; name: string; owner: string }>(
    `SELECT 'relation' AS kind, c.relname AS name, pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'drizzle') AND c.relkind IN ('r', 'v', 'S', 'm', 'f', 'p')
        AND pg_get_userbyid(c.relowner) = ANY($1)
     UNION ALL
     SELECT 'schema', n.nspname, pg_get_userbyid(n.nspowner)
       FROM pg_namespace n WHERE pg_get_userbyid(n.nspowner) = ANY($1)
     UNION ALL
     SELECT 'database', d.datname, pg_get_userbyid(d.datdba)
       FROM pg_database d WHERE pg_get_userbyid(d.datdba) = ANY($1)
     UNION ALL
     SELECT 'function', p.proname, pg_get_userbyid(p.proowner)
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) = ANY($2)`,
    [
      [
        "megagrupos_app_public",
        "megagrupos_app_admin",
        "megagrupos_definer",
        "megagrupos_auth_verifier",
        "megagrupos_chain_exporter",
        "megagrupos_app",
      ],
      [
        "megagrupos_app_public",
        "megagrupos_app_admin",
        "megagrupos_auth_verifier",
        "megagrupos_chain_exporter",
        "megagrupos_app",
      ],
    ],
  );
  for (const row of owned.rows) {
    problems.push(`${row.owner} must not own the ${row.kind} ${row.name}`);
  }

  const memberships = await pool.query<{ member: string; role: string }>(
    `SELECT u.rolname AS member, g.rolname AS role
       FROM pg_auth_members m
       JOIN pg_roles u ON u.oid = m.member
       JOIN pg_roles g ON g.oid = m.roleid
      WHERE u.rolname = ANY($1)`,
    [
      [
        "megagrupos_app_public",
        "megagrupos_app_admin",
        "megagrupos_definer",
        "megagrupos_auth_verifier",
        "megagrupos_chain_exporter",
        "megagrupos_app",
      ],
    ],
  );
  for (const row of memberships.rows) {
    problems.push(`${row.member} must not be a member of ${row.role}`);
  }
  const intoOwner = await pool.query<{ member: string; role: string }>(
    `SELECT u.rolname AS member, g.rolname AS role
       FROM pg_auth_members m
       JOIN pg_roles u ON u.oid = m.member
       JOIN pg_roles g ON g.oid = m.roleid
      WHERE g.rolname = 'megagrupos_migrator' OR g.rolsuper`,
  );
  for (const row of intoOwner.rows) {
    if (row.member.startsWith("megagrupos_app") || row.member === "megagrupos_auth_verifier") {
      problems.push(`${row.member} must not be a member of ${row.role}`);
    }
  }
  return problems;
}

/** Human-readable differences; empty when the live database matches the manifest. */
export function diffSnapshots(expected: SchemaSnapshot, actual: SchemaSnapshot): string[] {
  const problems: string[] = [];
  const keyed = <T>(label: string, a: Record<string, T>, b: Record<string, T>) => {
    for (const key of Object.keys(a)) {
      if (!(key in b)) problems.push(`${label} ${key}: missing`);
      else if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        problems.push(
          `${label} ${key}: expected ${JSON.stringify(a[key])}, found ${JSON.stringify(b[key])}`,
        );
      }
    }
    for (const key of Object.keys(b)) {
      if (!(key in a)) problems.push(`${label} ${key}: not in the manifest`);
    }
  };
  const listed = (label: string, a: string[], b: string[]) => {
    const missing = a.filter((line) => !b.includes(line));
    const extra = b.filter((line) => !a.includes(line));
    for (const line of missing) problems.push(`${label} missing or changed: ${line}`);
    for (const line of extra) problems.push(`${label} unexpected: ${line}`);
  };
  keyed("relation", expected.relations, actual.relations);
  keyed("function", expected.functions, actual.functions);
  keyed("role", expected.roles, actual.roles);
  listed("trigger", expected.triggers, actual.triggers);
  listed("constraint", expected.constraints, actual.constraints);
  listed("schema grant", expected.schemaAcl, actual.schemaAcl);
  listed("permission", expected.permissions ?? [], actual.permissions);
  listed(
    "database PUBLIC privilege",
    expected.databasePublicPrivileges,
    actual.databasePublicPrivileges,
  );
  return problems;
}
