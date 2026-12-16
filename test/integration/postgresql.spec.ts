/**
 * PostgreSQL 集成测试（docker compose postgres:16，端口 54321）
 * 未设置 SQLTRANSLATOR_TEST_PG_HOST/PORT 时自动跳过
 */
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import { createClient } from '../../src/index.js';
import { defaultRegistry } from '../../src/client/registry.js';
import type { PostgresqlConfig } from '../../src/types/config.js';
import type { DbClient } from '../../src/client/index.js';

const host = process.env.SQLTRANSLATOR_TEST_PG_HOST;
const port = process.env.SQLTRANSLATOR_TEST_PG_PORT;
const cfg: PostgresqlConfig | null =
  host && port
    ? {
        type: 'postgresql',
        host,
        port: Number(port),
        user: process.env.SQLTRANSLATOR_TEST_PG_USER ?? 'test',
        password: process.env.SQLTRANSLATOR_TEST_PG_PASSWORD ?? 'test',
        database: process.env.SQLTRANSLATOR_TEST_PG_DATABASE ?? 'testdb',
      }
    : null;

const describePg = cfg ? describe : describe.skip;

describePg('PostgreSQL（docker 54321）', () => {
  let db: DbClient;

  beforeAll(async () => {
    db = createClient(cfg!);
    const t = await db.testConnection();
    if (!t.success) throw new Error(`连接失败: ${t.message}`);
  });

  afterAll(async () => {
    await defaultRegistry.destroyAll();
  });

  test('testConnection 成功', async () => {
    expect((await db!.testConnection()).success).toBe(true);
  });

  test('query + 参数绑定（$1 占位符）+ 分页', async () => {
    const res = await db!.query('SELECT * FROM users WHERE age > $1', [22]);
    expect(res.rows.map((r: any) => r.name).sort()).toEqual(['alice', 'carol']);
    expect(res.total).toBe(2);

    const paged = await db!.run({ sql: 'SELECT * FROM users ORDER BY id', offset: 1, limit: 1 });
    expect(paged.rows[0]).toMatchObject({ name: 'bob' });
    expect((paged as any).total).toBe(3);
  });

  test('whereClause 包装（CTE）', async () => {
    const res = await db!.run({ sql: 'SELECT * FROM users', whereClause: 'age >= 25' });
    expect(res.rows.map((r: any) => r.name).sort()).toEqual(['alice', 'carol']);
  });

  test('聚合 / JOIN', async () => {
    const agg = await db!.query('SELECT COUNT(*) AS cnt, AVG(age) AS avg_age FROM users');
    expect(agg.rows[0]).toMatchObject({ cnt: '3' }); // pg bigint 返回字符串

    const joinRes = await db!.query(
      `SELECT u.name, COUNT(o.id) AS n FROM users u
       LEFT JOIN orders o ON u.id = o.user_id
       GROUP BY u.name ORDER BY u.name`,
    );
    expect(joinRes.rows).toEqual([
      { name: 'alice', n: '2' },
      { name: 'bob', n: '0' },
      { name: 'carol', n: '1' },
    ]);
  });

  test('DML：INSERT/UPDATE/DELETE + RETURNING + 护栏', async () => {
    // 独立临时表，避免污染种子数据
    await db!.execute('CREATE TABLE tmp_dml (id SERIAL PRIMARY KEY, name TEXT, age INTEGER)');
    try {
      const ins = await db!.execute(
        "INSERT INTO tmp_dml (name, age) VALUES ('dave', 40) RETURNING id",
      );
      expect(ins.returning?.[0]?.id).toBeDefined();

      const upd = await db!.execute('UPDATE tmp_dml SET age = age + 1 WHERE name = $1', ['dave']);
      expect(upd.affectedRows).toBe(1);

      const del = await db!.execute('DELETE FROM tmp_dml WHERE name = $1', ['dave']);
      expect(del.affectedRows).toBe(1);

      await expect(db!.execute('UPDATE tmp_dml SET age = 0')).rejects.toMatchObject({
        code: 'DML_BLOCKED',
      });
    } finally {
      await db!.execute('DROP TABLE IF EXISTS tmp_dml');
    }
  });

  test('dml.returning=true 回读被写行', async () => {
    const ret = createClient({ ...cfg!, dml: { returning: true } });
    await ret.execute('CREATE TABLE tmp_ret (id SERIAL PRIMARY KEY, v INTEGER)');
    try {
      await ret.execute('INSERT INTO tmp_ret (v) VALUES (1), (2)');
      const upd = await ret.execute('UPDATE tmp_ret SET v = v + 10 WHERE id = 1');
      expect(upd.affectedRows).toBe(1);
      expect(upd.returning).toEqual([{ id: 1, v: 11 }]);
      const ins = await ret.execute('INSERT INTO tmp_ret (v) VALUES (5)');
      expect(ins.returning).toHaveLength(1);
    } finally {
      await ret.execute('DROP TABLE IF EXISTS tmp_ret').catch(() => undefined);
      await ret.destroy();
    }
  });

  test('元信息：表/列/行数/DDL', async () => {
    const tables = await db!.getTables();
    expect(tables).toContain('users');

    const cols = await db!.getColumns('users');
    expect(cols.find((c) => c.field_name === 'id')?.is_primary).toBe(1);
    expect(cols.find((c) => c.field_name === 'name')?.field_desc).toBe('用户姓名');

    expect(await db!.getRowsCount('users')).toBe(3);
    expect(await db!.getRowsCount('users', 'age > 21')).toBe(2);

    const ddl = await db!.getTableDDL('users');
    expect(ddl).toContain('CREATE TABLE');
    expect(ddl).toContain(`COMMENT ON TABLE "users" IS '用户表';`);
    expect(ddl).toContain(`COMMENT ON COLUMN "users"."name" IS '用户姓名';`);
    expect(ddl).toContain('"name" character varying(100) NOT NULL');
    expect(ddl).toContain('PRIMARY KEY ("id")');
  });

  test('结构 JSON 检出：字段/索引/外键/注释/DDL', async () => {
    const schema = await db!.getTableSchema('users');
    expect(schema.kind).toBe('table');
    expect(schema.comment).toBe('用户表');
    expect(schema.columns.find((c) => c.name === 'id')).toMatchObject({
      primaryKey: true,
      type: 'integer',
      autoIncrement: true,
    });
    expect(schema.columns.find((c) => c.name === 'name')).toMatchObject({
      type: 'character varying(100)',
      comment: '用户姓名',
    });
    expect(schema.indexes!.some((i) => i.name === 'idx_users_age')).toBe(true);
    expect(schema.indexes!.find((i) => i.name === 'idx_users_age')?.type).toBe('btree');
    expect(schema.ddl).toContain('CREATE TABLE');
    expect(schema.ddl).toContain(`COMMENT ON TABLE "users" IS '用户表';`);

    const orderSchema = await db!.getTableSchema('orders');
    const fk = orderSchema.foreignKeys!.find((f) => f.columns.includes('user_id'))!;
    expect(fk).toMatchObject({ refTable: 'users', onDelete: 'CASCADE' });

    // 支持 schema.table 限定
    const qualified = await db!.getTableSchema('public.users');
    expect(qualified.name).toBe('users');
    expect(qualified.comment).toBe('用户表');
  });

  test('视图结构与注释', async () => {
    await db!.execute(
      'CREATE OR REPLACE VIEW tmp_users_view AS SELECT id, name FROM users',
    );
    await db!.execute("COMMENT ON VIEW tmp_users_view IS '用户视图'");
    try {
      const schema = await db!.getTableSchema('tmp_users_view');
      expect(schema.kind).toBe('view');
      expect(schema.comment).toBe('用户视图');
      expect(schema.columns.map((c) => c.name)).toEqual(['id', 'name']);
      expect(schema.ddl).toContain('CREATE VIEW "tmp_users_view" AS');
      expect(schema.ddl).toContain(`COMMENT ON VIEW "tmp_users_view" IS '用户视图';`);
    } finally {
      await db!.execute('DROP VIEW IF EXISTS tmp_users_view');
    }
  });

  test('非 public schema：限定名解析与 schema 配置', async () => {
    await db!.execute('DROP SCHEMA IF EXISTS app_test CASCADE');
    await db!.execute('CREATE SCHEMA app_test');
    await db!.execute(
      'CREATE TABLE app_test.items (id SERIAL PRIMARY KEY, title VARCHAR(50) NOT NULL)',
    );
    await db!.execute("COMMENT ON TABLE app_test.items IS '业务表'");
    await db!.execute("COMMENT ON COLUMN app_test.items.title IS '标题'");
    const appDb = createClient({ ...cfg!, schema: 'app_test' });

    try {
      // public 数据源用限定名访问
      const qualified = await db!.getTableSchema('app_test.items');
      expect(qualified).toMatchObject({ name: 'items', schema: 'app_test', comment: '业务表' });
      expect(qualified.columns.find((c) => c.name === 'title')).toMatchObject({
        type: 'character varying(50)',
        comment: '标题',
      });
      expect(qualified.ddl).toContain('CREATE TABLE "app_test"."items"');
      expect(qualified.ddl).toContain(`COMMENT ON TABLE "app_test"."items" IS '业务表';`);

      // schema 配置后可直接用裸表名
      expect(await appDb.getTables()).toContain('items');
      const viaSchema = await appDb.getTableSchema('items');
      expect(viaSchema.comment).toBe('业务表');
      expect(viaSchema.columns.map((c) => c.name)).toEqual(['id', 'title']);
    } finally {
      await appDb.destroy().catch(() => undefined);
      await db!.execute('DROP SCHEMA IF EXISTS app_test CASCADE');
    }
  });

  test('真实业务表 wb_agent_session：类型精度/默认值/主键/索引/注释', async () => {
    const schema = await db!.getTableSchema('public.wb_agent_session');
    expect(schema).toMatchObject({
      name: 'wb_agent_session',
      schema: 'public',
      kind: 'table',
      comment: 'Agent 对话会话表——管理每次用户与 AI 的交互会话',
    });
    expect(schema.columns.map((c) => c.name)).toEqual([
      'id',
      'session_id',
      'username',
      'title',
      'preview',
      'context_summary',
      'message_count',
      'created_at',
      'updated_at',
      'is_deleted',
      'is_pinned',
    ]);
    const byName = Object.fromEntries(schema.columns.map((c) => [c.name, c]));

    expect(byName.id).toMatchObject({
      type: 'uuid',
      nullable: false,
      primaryKey: true,
      autoIncrement: false,
      default: 'wb_uuidv7()',
      ordinal: 1,
    });
    expect(byName.session_id).toMatchObject({
      type: 'uuid',
      nullable: false,
      primaryKey: false,
      comment: '会话全局唯一标识（UUID）',
    });
    expect(byName.username).toMatchObject({
      type: 'character varying(64)',
      nullable: false,
      default: "''::character varying",
      comment: '会话所属用户',
    });
    expect(byName.title).toMatchObject({
      type: 'character varying(255)',
      nullable: true,
      comment: '会话标题（自动生成或用户修改）',
    });
    expect(byName.preview).toMatchObject({
      type: 'character varying(500)',
      nullable: true,
      comment: '最新一条消息的文本截取（用于列表预览）',
    });
    expect(byName.context_summary).toMatchObject({
      type: 'text',
      nullable: true,
      comment: '长对话历史压缩摘要，用于 LLM 上下文恢复',
    });
    expect(byName.message_count).toMatchObject({
      type: 'integer',
      nullable: false,
      default: '0',
      comment: '该会话包含的消息总数',
    });
    expect(byName.created_at).toMatchObject({
      type: 'timestamp(6) with time zone',
      nullable: false,
      default: 'now()',
    });
    expect(byName.updated_at).toMatchObject({
      type: 'timestamp(6) with time zone',
      nullable: false,
      default: 'now()',
      comment: '最后活跃时间（有新消息时更新）',
    });
    expect(byName.is_deleted).toMatchObject({
      type: 'boolean',
      nullable: false,
      default: 'false',
      comment: '软删除标记',
    });
    expect(byName.is_pinned).toMatchObject({
      type: 'boolean',
      nullable: false,
      default: 'false',
    });

    const indexes = Object.fromEntries(schema.indexes!.map((i) => [i.name, i]));
    expect(indexes['wb_agent_session_pkey']).toMatchObject({
      unique: true,
      columns: ['id'],
      type: 'btree',
    });
    expect(indexes['idx_session_updated_at']).toMatchObject({
      unique: false,
      columns: ['updated_at'],
      type: 'btree',
    });
    expect(indexes['idx_session_username']).toMatchObject({
      unique: false,
      columns: ['username'],
      type: 'btree',
    });
    expect(indexes['uk_session_id']).toMatchObject({
      unique: true,
      columns: ['session_id'],
      type: 'btree',
    });

    expect(schema.ddl).toContain('CREATE TABLE "wb_agent_session" (');
    expect(schema.ddl).toContain('"id" uuid DEFAULT wb_uuidv7() NOT NULL');
    expect(schema.ddl).toContain(
      `"username" character varying(64) DEFAULT ''::character varying NOT NULL`,
    );
    expect(schema.ddl).toContain('"message_count" integer DEFAULT 0 NOT NULL');
    expect(schema.ddl).toContain(
      '"created_at" timestamp(6) with time zone DEFAULT now() NOT NULL',
    );
    expect(schema.ddl).toContain('"is_deleted" boolean DEFAULT false NOT NULL');
    expect(schema.ddl).toContain(
      'CONSTRAINT "wb_agent_session_pkey" PRIMARY KEY ("id")',
    );
    expect(schema.ddl).toContain(
      `COMMENT ON TABLE "wb_agent_session" IS 'Agent 对话会话表——管理每次用户与 AI 的交互会话';`,
    );
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_agent_session"."session_id" IS '会话全局唯一标识（UUID）';`,
    );
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_agent_session"."context_summary" IS '长对话历史压缩摘要，用于 LLM 上下文恢复';`,
    );
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_agent_session"."is_deleted" IS '软删除标记';`,
    );

    // getColumns 字段描述/展示类型与主键标记
    const fields = await db!.getColumns('wb_agent_session');
    expect(fields.find((f) => f.field_name === 'id')).toMatchObject({
      field_type: 'uuid',
      display_type: 'string',
      is_primary: 1,
    });
    expect(fields.find((f) => f.field_name === 'username')).toMatchObject({
      field_type: 'character varying(64)',
      display_type: 'string',
      field_desc: '会话所属用户',
      is_primary: 0,
    });
    expect(fields.find((f) => f.field_name === 'message_count')).toMatchObject({
      field_type: 'integer',
      display_type: 'number',
      field_desc: '该会话包含的消息总数',
    });
    expect(fields.find((f) => f.field_name === 'updated_at')).toMatchObject({
      field_type: 'timestamp(6) with time zone',
      display_type: 'date',
      field_desc: '最后活跃时间（有新消息时更新）',
    });

    // getTableDDL 单表路径同样带注释
    const ddl = await db!.getTableDDL('wb_agent_session');
    expect(ddl).toContain('CREATE TABLE "wb_agent_session"');
    expect(ddl).toContain(
      `COMMENT ON TABLE "wb_agent_session" IS 'Agent 对话会话表——管理每次用户与 AI 的交互会话';`,
    );
  });

  test('真实业务表 wb_dataset：jsonb/关键字列名/无默认值时间字段/注释', async () => {
    const schema = await db!.getTableSchema('public.wb_dataset');
    expect(schema).toMatchObject({
      name: 'wb_dataset',
      schema: 'public',
      kind: 'table',
      comment: '数据集表——从数据源中抽取加工后的数据视图，支持跨表查询',
    });
    expect(schema.columns.map((c) => c.name)).toEqual([
      'id',
      'name',
      'description',
      'mapping_type',
      'ds_ids',
      'table_ids',
      'query',
      'view_config',
      'visibility',
      'owner',
      'created_by',
      'created_at',
      'updated_at',
      'is_deleted',
    ]);
    const byName = Object.fromEntries(schema.columns.map((c) => [c.name, c]));

    expect(byName.id).toMatchObject({
      type: 'uuid',
      nullable: false,
      primaryKey: true,
      autoIncrement: false,
      default: 'wb_uuidv7()',
      ordinal: 1,
    });
    expect(byName.name).toMatchObject({
      type: 'character varying(255)',
      nullable: false,
      comment: '数据集名称',
    });
    expect(byName.description).toMatchObject({
      type: 'character varying(255)',
      nullable: true,
      comment: '数据集描述说明',
    });
    expect(byName.mapping_type).toMatchObject({
      type: 'character varying(255)',
      nullable: false,
      comment: '映射类型：single_table/custom_sql/mongo_query/jsonpath',
    });
    expect(byName.ds_ids).toMatchObject({
      type: 'jsonb',
      nullable: false,
      default: "'[]'::jsonb",
      comment: '关联的数据源ID列表（uuid 字符串数组，JSON）',
    });
    expect(byName.table_ids).toMatchObject({
      type: 'jsonb',
      nullable: false,
      default: "'[]'::jsonb",
      comment: '关联的数据源表ID列表（uuid 字符串数组，支持多表关联）',
    });
    expect(byName.query).toMatchObject({
      type: 'jsonb',
      nullable: true,
      comment: '查询配置 JSON（sql 语句 / express 表达式 / type 查询类型）',
    });
    expect(byName.query?.default).toBeUndefined();
    expect(byName.view_config).toMatchObject({
      type: 'jsonb',
      nullable: true,
      comment: '前端视图配置（搜索条件、排序规则、分页设置等）',
    });
    expect(byName.view_config?.default).toBeUndefined();
    expect(byName.visibility).toMatchObject({
      type: 'character varying(20)',
      nullable: false,
      default: "'public'::character varying",
      comment: '可见性：private/public/restricted',
    });
    expect(byName.owner).toMatchObject({
      type: 'character varying(255)',
      nullable: false,
      default: "''::character varying",
      comment: '数据集所有者',
    });
    expect(byName.created_by).toMatchObject({
      type: 'character varying(255)',
      nullable: false,
      comment: '创建人',
    });
    expect(byName.created_at).toMatchObject({
      type: 'timestamp(6) with time zone',
      nullable: false,
      ordinal: 12,
    });
    expect(byName.created_at?.default).toBeUndefined();
    expect(byName.updated_at).toMatchObject({
      type: 'timestamp(6) with time zone',
      nullable: false,
      ordinal: 13,
    });
    expect(byName.updated_at?.default).toBeUndefined();
    expect(byName.is_deleted).toMatchObject({
      type: 'boolean',
      nullable: false,
      default: 'false',
      comment: '软删除标记',
    });

    expect(schema.indexes).toEqual([
      { name: 'wb_dataset_pkey', unique: true, columns: ['id'], type: 'btree' },
    ]);

    expect(schema.ddl).toContain('CREATE TABLE "wb_dataset" (');
    expect(schema.ddl).toContain('"id" uuid DEFAULT wb_uuidv7() NOT NULL');
    expect(schema.ddl).toContain(`"ds_ids" jsonb DEFAULT '[]'::jsonb NOT NULL`);
    expect(schema.ddl).toContain(`"table_ids" jsonb DEFAULT '[]'::jsonb NOT NULL`);
    expect(schema.ddl).toContain('"query" jsonb');
    expect(schema.ddl).toContain('"view_config" jsonb');
    expect(schema.ddl).toContain(
      `"visibility" character varying(20) DEFAULT 'public'::character varying NOT NULL`,
    );
    expect(schema.ddl).toContain(
      `"owner" character varying(255) DEFAULT ''::character varying NOT NULL`,
    );
    expect(schema.ddl).toContain('"created_at" timestamp(6) with time zone NOT NULL');
    expect(schema.ddl).toContain('"updated_at" timestamp(6) with time zone NOT NULL');
    expect(schema.ddl).toContain('"is_deleted" boolean DEFAULT false NOT NULL');
    expect(schema.ddl).toContain('CONSTRAINT "wb_dataset_pkey" PRIMARY KEY ("id")');
    expect(schema.ddl).toContain(
      `COMMENT ON TABLE "wb_dataset" IS '数据集表——从数据源中抽取加工后的数据视图，支持跨表查询';`,
    );
    expect(schema.ddl).toContain(`COMMENT ON COLUMN "wb_dataset"."name" IS '数据集名称';`);
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_dataset"."mapping_type" IS '映射类型：single_table/custom_sql/mongo_query/jsonpath';`,
    );
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_dataset"."ds_ids" IS '关联的数据源ID列表（uuid 字符串数组，JSON）';`,
    );
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_dataset"."query" IS '查询配置 JSON（sql 语句 / express 表达式 / type 查询类型）';`,
    );
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_dataset"."owner" IS '数据集所有者';`,
    );
    expect(schema.ddl).toContain(
      `COMMENT ON COLUMN "wb_dataset"."is_deleted" IS '软删除标记';`,
    );

    const fields = await db!.getColumns('wb_dataset');
    expect(fields.find((f) => f.field_name === 'ds_ids')).toMatchObject({
      field_type: 'jsonb',
      display_type: 'json',
      field_desc: '关联的数据源ID列表（uuid 字符串数组，JSON）',
      is_primary: 0,
    });
    expect(fields.find((f) => f.field_name === 'visibility')).toMatchObject({
      field_type: 'character varying(20)',
      display_type: 'string',
      field_desc: '可见性：private/public/restricted',
    });
    expect(fields.find((f) => f.field_name === 'owner')?.field_desc).toBe('数据集所有者');

    const ddl = await db!.getTableDDL('public.wb_dataset');
    expect(ddl).toContain('CREATE TABLE "wb_dataset"');
    expect(ddl).toContain(
      `COMMENT ON TABLE "wb_dataset" IS '数据集表——从数据源中抽取加工后的数据视图，支持跨表查询';`,
    );
  });

  test('全库结构导出（长任务）→ JSON', async () => {
    const task = db!.getAllTableSchemas();
    const schemas = await task.promise;
    expect(task.status).toBe('done');
    expect(schemas.map((s) => s.name)).toEqual(expect.arrayContaining(['users', 'orders']));
    const users = schemas.find((s) => s.name === 'users')!;
    expect(users.comment).toBe('用户表');
    expect(users.columns.find((c) => c.name === 'name')?.comment).toBe('用户姓名');
    expect(users.ddl).toContain(`COMMENT ON TABLE "users" IS '用户表';`);
    const json = await db!.exportSchemaAsJson();
    expect(JSON.parse(json).some((s: any) => s.name === 'users')).toBe(true);
  });
});

test('PostgreSQL 集成测试需要环境变量（未启动时本文件整体跳过）', () => {
  expect(true).toBe(true);
});
