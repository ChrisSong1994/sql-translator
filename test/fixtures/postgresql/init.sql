-- PostgreSQL 测试种子数据（docker-entrypoint 挂载执行，PG 容器默认 UTF8）
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  age INTEGER,
  email VARCHAR(255) UNIQUE,
  balance NUMERIC(10,2) DEFAULT 0.00,
  is_active BOOLEAN DEFAULT TRUE,
  birthday DATE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
COMMENT ON COLUMN users.name IS '用户姓名';
COMMENT ON TABLE users IS '用户表';

CREATE TABLE orders (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount NUMERIC(10,2) NOT NULL,
  status VARCHAR(20) DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_users_age ON users (age);

INSERT INTO users (name, age, email, balance, is_active, birthday) VALUES
('alice', 30, 'alice@x.com', 100.50, TRUE, '1993-01-15'),
('bob', 20, 'bob@x.com', 0.00, FALSE, '2003-06-01'),
('carol', 25, 'carol@x.com', 50.00, TRUE, '1998-12-20');

INSERT INTO orders (user_id, amount, status) VALUES
(1, 10.50, 'paid'),
(1, 5.00, 'pending'),
(3, 99.00, 'paid');

-- 真实业务表样例（WizBuild）：uuid 主键 + 自定义默认函数 + 精度类型 + 普通/唯一索引 + 表/列注释
-- 原 DDL 中的 ALTER TABLE ... OWNER TO 依赖业务角色，测试环境省略
CREATE OR REPLACE FUNCTION wb_uuidv7() RETURNS uuid
LANGUAGE sql VOLATILE AS $$ SELECT gen_random_uuid() $$;

CREATE TABLE "public"."wb_agent_session" (
  "id" uuid NOT NULL DEFAULT wb_uuidv7(),
  "session_id" uuid NOT NULL,
  "username" varchar(64) COLLATE "pg_catalog"."default" NOT NULL DEFAULT ''::character varying,
  "title" varchar(255) COLLATE "pg_catalog"."default",
  "preview" varchar(500) COLLATE "pg_catalog"."default",
  "context_summary" text COLLATE "pg_catalog"."default",
  "message_count" int4 NOT NULL DEFAULT 0,
  "created_at" timestamptz(6) NOT NULL DEFAULT now(),
  "updated_at" timestamptz(6) NOT NULL DEFAULT now(),
  "is_deleted" bool NOT NULL DEFAULT false,
  "is_pinned" bool NOT NULL DEFAULT false,
  CONSTRAINT "wb_agent_session_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "idx_session_updated_at" ON "public"."wb_agent_session" USING btree (
  "updated_at" "pg_catalog"."timestamptz_ops" ASC NULLS LAST
);
CREATE INDEX "idx_session_username" ON "public"."wb_agent_session" USING btree (
  "username" COLLATE "pg_catalog"."default" "pg_catalog"."text_ops" ASC NULLS LAST
);
CREATE UNIQUE INDEX "uk_session_id" ON "public"."wb_agent_session" USING btree (
  "session_id" "pg_catalog"."uuid_ops" ASC NULLS LAST
);

COMMENT ON COLUMN "public"."wb_agent_session"."session_id" IS '会话全局唯一标识（UUID）';
COMMENT ON COLUMN "public"."wb_agent_session"."username" IS '会话所属用户';
COMMENT ON COLUMN "public"."wb_agent_session"."title" IS '会话标题（自动生成或用户修改）';
COMMENT ON COLUMN "public"."wb_agent_session"."preview" IS '最新一条消息的文本截取（用于列表预览）';
COMMENT ON COLUMN "public"."wb_agent_session"."context_summary" IS '长对话历史压缩摘要，用于 LLM 上下文恢复';
COMMENT ON COLUMN "public"."wb_agent_session"."message_count" IS '该会话包含的消息总数';
COMMENT ON COLUMN "public"."wb_agent_session"."updated_at" IS '最后活跃时间（有新消息时更新）';
COMMENT ON COLUMN "public"."wb_agent_session"."is_deleted" IS '软删除标记';
COMMENT ON TABLE "public"."wb_agent_session" IS 'Agent 对话会话表——管理每次用户与 AI 的交互会话';

-- 真实业务表样例（WizBuild）：jsonb 默认值 + 关键字列名（owner/query）+ 无默认值时间字段
CREATE TABLE "public"."wb_dataset" (
  "id" uuid NOT NULL DEFAULT wb_uuidv7(),
  "name" varchar(255) COLLATE "pg_catalog"."default" NOT NULL,
  "description" varchar(255) COLLATE "pg_catalog"."default",
  "mapping_type" varchar(255) COLLATE "pg_catalog"."default" NOT NULL,
  "ds_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "table_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "query" jsonb,
  "view_config" jsonb,
  "visibility" varchar(20) COLLATE "pg_catalog"."default" NOT NULL DEFAULT 'public'::character varying,
  "owner" varchar(255) COLLATE "pg_catalog"."default" NOT NULL DEFAULT ''::character varying,
  "created_by" varchar(255) COLLATE "pg_catalog"."default" NOT NULL,
  "created_at" timestamptz(6) NOT NULL,
  "updated_at" timestamptz(6) NOT NULL,
  "is_deleted" bool NOT NULL DEFAULT false,
  CONSTRAINT "wb_dataset_pkey" PRIMARY KEY ("id")
);

COMMENT ON COLUMN "public"."wb_dataset"."name" IS '数据集名称';
COMMENT ON COLUMN "public"."wb_dataset"."description" IS '数据集描述说明';
COMMENT ON COLUMN "public"."wb_dataset"."mapping_type" IS '映射类型：single_table/custom_sql/mongo_query/jsonpath';
COMMENT ON COLUMN "public"."wb_dataset"."ds_ids" IS '关联的数据源ID列表（uuid 字符串数组，JSON）';
COMMENT ON COLUMN "public"."wb_dataset"."table_ids" IS '关联的数据源表ID列表（uuid 字符串数组，支持多表关联）';
COMMENT ON COLUMN "public"."wb_dataset"."query" IS '查询配置 JSON（sql 语句 / express 表达式 / type 查询类型）';
COMMENT ON COLUMN "public"."wb_dataset"."view_config" IS '前端视图配置（搜索条件、排序规则、分页设置等）';
COMMENT ON COLUMN "public"."wb_dataset"."visibility" IS '可见性：private/public/restricted';
COMMENT ON COLUMN "public"."wb_dataset"."owner" IS '数据集所有者';
COMMENT ON COLUMN "public"."wb_dataset"."created_by" IS '创建人';
COMMENT ON COLUMN "public"."wb_dataset"."is_deleted" IS '软删除标记';
COMMENT ON TABLE "public"."wb_dataset" IS '数据集表——从数据源中抽取加工后的数据视图，支持跨表查询';
