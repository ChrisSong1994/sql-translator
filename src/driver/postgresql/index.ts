/**
 * PostgreSQL 驱动
 * 元数据：pg_catalog（pg_class / pg_attribute / pg_description / pg_constraint）
 * 执行：SELECT 分页（CTE 包装）、DML（rowCount + RETURNING）、DDL 透传
 */
import knex from 'knex';
import { SqlEngineError, wrapError } from '../../errors.js';
import { normalizeSql } from '../../core/sql/normalize.js';
import {
  hasPaginationClause,
  buildPagedSql,
  buildCountSql,
  wrapWithWhereClause,
} from '../../core/sql/pagination.js';
import {
  detectStatementType,
  isDmlStatement,
  hasDmlWhere,
  countInsertValueRows,
  type DmlStatementType,
} from '../../core/sql/statement.js';
import { createTask } from '../../types/task.js';
import { mapPostgresColumnsToFields } from '../../core/field-mapper/postgresql.js';
import type { SqlDriver, PoolHandle } from '../interface.js';
import type { PostgresqlConfig, SchemaOptions } from '../../types/config.js';
import type {
  ExecResult,
  ExplainResult,
  Field,
  QueryResult,
  RunSqlRequest,
  TestResult,
  WriteResult,
} from '../../types/result.js';
import type { TableSchema } from '../../types/schema.js';
import type { IntrospectTask } from '../../types/task.js';
import type { TransactionHandle } from '../../types/transaction.js';
import { PostgresqlPoolHandle, buildPgSslConfig } from './pool.js';
import {
  buildPgTableDDL,
  buildPgTableSchema,
  listPgTableNames,
  loadPgDDLStructure,
  loadPgStructure,
  loadPgStructures,
  loadPgTableColumns,
  parsePgTableName,
} from './meta.js';

type Knex = Awaited<ReturnType<PostgresqlPoolHandle['getKnex']>>;

/** PG $n 占位符 → knex '?'（knex pg 只支持 ? bindings） */
export function pgParamsToQuestion(sql: string): string {
  return String(sql).replace(/\$(\d+)/g, '?');
}

/** pg 驱动返回的 field 元数据 */
interface PgRawField {
  name: string;
  dataTypeID: number;
}

/** 批量解析 OID → typname */
async function resolvePostgresTypeOids(k: Knex, oids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (!oids.length) return map;
  const res = (await k.raw('SELECT oid, typname FROM pg_type WHERE oid = ANY(?)', [oids])) as {
    rows?: Array<{ oid: number; typname: string }>;
  };
  for (const row of res.rows || []) map.set(row.oid, row.typname);
  return map;
}

export class PostgresqlDriver implements SqlDriver {
  readonly dialect = 'postgresql';

  async createPool(config: PostgresqlConfig): Promise<PoolHandle> {
    if (config.type !== 'postgresql') {
      throw new SqlEngineError('UNSUPPORTED_DIALECT', `postgresql 驱动收到 ${config.type} 配置`);
    }
    return new PostgresqlPoolHandle(config);
  }

  /** EXPLAIN 执行计划（返回 QUERY PLAN 文本行） */
  async explain(pool: PoolHandle, request: RunSqlRequest): Promise<ExplainResult> {
    const handle = pool as PostgresqlPoolHandle;
    const k = await handle.getKnex();
    const sql = pgParamsToQuestion(normalizeSql(request.sql));
    const res = (await k.raw(`EXPLAIN ${sql}`, this.bind(request.params))) as {
      rows?: Array<Record<string, unknown>>;
    };
    const plan = (res.rows || []).map((r) => {
      const first = Object.values(r)[0];
      return String(first ?? '');
    });
    return { dialect: 'postgresql', sql, params: request.params, plan };
  }

  // ==================== 连接测试 ====================

  async testConnection(config: PostgresqlConfig): Promise<TestResult> {
    let k: Knex | null = null;
    try {
      k = knex({
        client: 'pg',
        connection: {
          host: config.host,
          port: Number(config.port ?? 5432),
          user: config.user || config.username,
          password: config.password,
          database: config.database,
          ssl: buildPgSslConfig(config),
          connectionTimeoutMillis: config.connectionTimeoutMillis ?? 15000,
        },
      });
      await k.raw('SELECT 1');
      return { success: true, message: 'PostgreSQL connection test successful' };
    } catch (err) {
      const e = err as Error;
      return { success: false, message: `PostgreSQL connection test failed: ${e.message}` };
    } finally {
      if (k) {
        try {
          await k.destroy();
        } catch {
          // ignore
        }
      }
    }
  }

  // ==================== 元信息 ====================

  async getTableList(pool: PoolHandle): Promise<string[]> {
    const k = await (pool as PostgresqlPoolHandle).getKnex();
    const schema = (pool as PostgresqlPoolHandle).config.schema || 'public';
    return listPgTableNames(k, schema);
  }

  async getTableDDL(pool: PoolHandle, table: string): Promise<string> {
    const handle = pool as PostgresqlPoolHandle;
    const k = await handle.getKnex();
    const { schema, table: tableName } = parsePgTableName(table, handle.config.schema || 'public');
    const structure = await loadPgDDLStructure(k, schema, tableName);
    if (!structure || !structure.columns.length) return '';
    return buildPgTableDDL(structure);
  }

  async getPreviewRows(
    pool: PoolHandle,
    table: string,
    offset: number,
    limit: number,
    whereClause?: string,
  ): Promise<any[]> {
    const k = await (pool as PostgresqlPoolHandle).getKnex();
    let query = k(table).select('*');
    if (whereClause) query = query.whereRaw(whereClause);
    const rows = await query.limit(limit).offset(offset);
    return rows as any[];
  }

  async getColumns(pool: PoolHandle, table: string): Promise<Field[]> {
    const handle = pool as PostgresqlPoolHandle;
    const k = await handle.getKnex();
    const { schema, table: tableName } = parsePgTableName(table, handle.config.schema || 'public');
    const columns = await loadPgTableColumns(k, schema, tableName);
    return mapPostgresColumnsToFields(
      columns.map((col) => ({
        Field: col.name,
        Type: col.type,
        Null: col.notNull ? 'NO' : 'YES',
        Default: col.defaultExpr ?? null,
        Comment: col.comment ?? '',
        Key: col.primaryKey ? 'PRI' : '',
      })),
    );
  }

  async getRowsCount(pool: PoolHandle, table: string, whereClause?: string): Promise<number> {
    const k = await (pool as PostgresqlPoolHandle).getKnex();
    let query = k(table).count<{ total: string }>({ total: '*' });
    if (whereClause) query = query.whereRaw(whereClause);
    const row = await query.first();
    const total = row ? Number(row.total) : 0;
    return Number.isNaN(total) ? 0 : total;
  }

  // ==================== SQL 执行 ====================

  async runSql(pool: PoolHandle, request: RunSqlRequest): Promise<ExecResult> {
    const handle = pool as PostgresqlPoolHandle;
    const k = await handle.getKnex();
    return this.runSqlWithKnex(k, handle, request);
  }

  /** 事务/常规共用执行核心（k 可指定为事务连接） */
  runSqlWithKnex(k: Knex, handle: PostgresqlPoolHandle, request: RunSqlRequest): Promise<ExecResult> {
    const sql = pgParamsToQuestion(normalizeSql(request.sql));
    const type = detectStatementType(sql);
    try {
      if (isDmlStatement(type)) {
        return this.runDml(handle, k, sql, request.params, type, request.dml);
      }
      if (type === 'SELECT') {
        return this.runSelect(k, sql, request);
      }
      if (type === 'DDL' || type === 'TRANSACTION') {
        return k.raw(sql, this.bind(request.params)).then((res: { rowCount?: number }) => ({
          affectedRows: Number(res.rowCount ?? 0),
        }));
      }
      throw new SqlEngineError('QUERY_FAILED', `暂不支持执行 ${type} 语句`);
    } catch (err) {
      if (err instanceof SqlEngineError) return Promise.reject(err);
      return Promise.reject(wrapError('QUERY_FAILED', err));
    }
  }

  /** 事务：knex.transaction（fn 抛错自动回滚，成功自动提交） */
  async withTransaction<T>(
    pool: PoolHandle,
    fn: (tx: TransactionHandle) => Promise<T>,
  ): Promise<T> {
    const handle = pool as PostgresqlPoolHandle;
    const k = await handle.getKnex();
    const self = this;
    return k.transaction(async (trx) => {
      const tx: TransactionHandle = {
        runSql: (req) => self.runSqlWithKnex(trx as Knex, handle, req),
        query: (sql, params) =>
          self.runSqlWithKnex(trx as Knex, handle, { sql, params }) as Promise<QueryResult>,
        execute: (sql, params) =>
          self.runSqlWithKnex(trx as Knex, handle, { sql, params }) as Promise<WriteResult>,
        commit: async () => {
          await (trx.commit() as unknown as Promise<void>);
        },
        rollback: async () => {
          await (trx.rollback() as unknown as Promise<void>);
        },
      };
      return fn(tx);
    });
  }

  private bind(params?: unknown[]): any[] {
    return (params ?? []) as any[];
  }

  private async runSelect(
    k: Knex,
    sql: string,
    request: RunSqlRequest,
  ): Promise<{ rows: any[]; fields: Field[]; total: number; offset: number; limit: number }> {
    const offset = Math.max(Number(request.offset ?? 0), 0);
    const limit = Math.max(Number(request.limit ?? 100), 0);
    const params = this.bind(request.params);

    let baseSql = sql;
    if (request.whereClause) {
      baseSql = wrapWithWhereClause(sql, request.whereClause, { supportsCTE: true }); // PG 8.4+
    }

    // 用户 SQL 自带分页 → 直接执行
    if (hasPaginationClause(baseSql, [/\bfetch\s+first\b/i, /\btop\b/i])) {
      const res = (await k.raw(baseSql, params)) as { rows: any[]; fields?: PgRawField[] };
      const fields = await this.mapFields(k, res.fields || []);
      return { rows: res.rows, fields, total: res.rows.length, offset, limit };
    }

    const countRes = (await k.raw(buildCountSql(baseSql), params)) as {
      rows?: Array<{ total?: string | number }>;
    };
    const total = Number(countRes.rows?.[0]?.total ?? 0);

    const pageRes = (await k.raw(buildPagedSql(baseSql, limit, offset), params)) as {
      rows: any[];
      fields?: PgRawField[];
    };
    const fields = await this.mapFields(k, pageRes.fields || []);
    return {
      rows: pageRes.rows,
      fields,
      total: Number.isNaN(total) ? 0 : total,
      offset,
      limit,
    };
  }

  private async mapFields(k: Knex, rawFields: PgRawField[]): Promise<Field[]> {
    const oidMap = await resolvePostgresTypeOids(
      k,
      rawFields.map((f) => f.dataTypeID).filter(Boolean),
    );
    const columns = rawFields.map((field) => ({
      Field: field.name,
      Type: oidMap.get(field.dataTypeID) || 'text',
      Default: null,
    }));
    return mapPostgresColumnsToFields(columns);
  }

  private async runDml(
    handle: PostgresqlPoolHandle,
    k: Knex,
    sql: string,
    params: unknown[] | undefined,
    type: DmlStatementType,
    dmlOverride?: import('../../types/config.js').DmlOptions,
  ): Promise<WriteResult> {
    const dml = dmlOverride ?? handle.config.dml ?? {};
    const args = this.bind(params);

    if (
      (type === 'UPDATE' || type === 'DELETE') &&
      dml.requireWhereForUpdateDelete !== false &&
      !hasDmlWhere(sql)
    ) {
      throw new SqlEngineError(
        'DML_BLOCKED',
        `禁止无 WHERE 的 ${type}（config.dml.requireWhereForUpdateDelete 可关闭）`,
      );
    }
    if (type === 'INSERT' && dml.maxInsertRows) {
      const rows = countInsertValueRows(sql);
      if (rows > dml.maxInsertRows) {
        throw new SqlEngineError('DML_BLOCKED', `INSERT 行数 ${rows} 超过上限 ${dml.maxInsertRows}`);
      }
    }

    let execSql = sql;
    const hasReturning = /\breturning\b/i.test(sql);
    const needReturning = dml.returning && !hasReturning;
    if (needReturning) {
      execSql = `${sql} RETURNING *`;
    }
    const res = (await k.raw(execSql, args)) as { rowCount?: number; rows?: any[] };

    const writeResult: WriteResult = { affectedRows: Number(res.rowCount ?? 0) };
    // SQL 自带 RETURNING 或 dml.returning → 回传被写行
    if (hasReturning || needReturning) {
      writeResult.returning = res.rows || [];
      writeResult.affectedRows = writeResult.returning.length;
    }
    return writeResult;
  }

  // ==================== 结构 JSON 检出 ====================

  async getTableSchema(pool: PoolHandle, table: string): Promise<TableSchema> {
    const handle = pool as PostgresqlPoolHandle;
    const k = await handle.getKnex();
    const { schema, table: tableName } = parsePgTableName(table, handle.config.schema || 'public');
    const structure = await loadPgStructure(k, schema, tableName);
    if (!structure || !structure.columns.length) {
      throw new SqlEngineError('TABLE_NOT_FOUND', `表 ${tableName} 不存在`);
    }
    return buildPgTableSchema(structure);
  }

  getAllTableSchemas(pool: PoolHandle, opts?: SchemaOptions): IntrospectTask<TableSchema[]> {
    const handle = pool as PostgresqlPoolHandle;
    return createTask<TableSchema[]>(async (ctx) => {
      const k = await handle.getKnex();
      const schema = handle.config.schema || 'public';
      // 批量读取：整个 schema 只发 5 条 pg_catalog 查询（列/主键/索引/外键/关系），
      // 不再按表逐条往返（旧实现每张表 5 条 SQL + DDL 查询）
      const structures = await loadPgStructures(k, schema);
      const total = structures.length;
      const schemas: TableSchema[] = [];
      for (let i = 0; i < total; i++) {
        if (ctx.isCancelled()) break;
        const structure = structures[i]!;
        ctx.report({ stage: 'introspecting', processed: i, total, message: structure.relation.name });
        if (!structure.columns.length) continue;
        schemas.push(buildPgTableSchema(structure));
      }
      if (!ctx.isCancelled() && total > 0) {
        ctx.report({ stage: 'introspecting', processed: total, total });
      }
      void opts;
      return schemas;
    });
  }
}

export const postgresqlDriver = new PostgresqlDriver();
