"""dogs 表增加 imu_start_date / imu_end_date（支持同项圈按日期换狗），并完成 2026-11-28 久久→富贵交接

Revision ID: g4c1e8f2a9b3
Revises: f3b9d5e7c2a1
"""

import sqlalchemy as sa
from alembic import op

revision = "g4c1e8f2a9b3"
down_revision = "f3b9d5e7c2a1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    cols = {c["name"] for c in insp.get_columns("dogs")}
    if "imu_start_date" not in cols:
        op.add_column("dogs", sa.Column("imu_start_date", sa.Date(), nullable=True, comment="项圈开始佩戴日期（同设备换狗用）"))
    if "imu_end_date" not in cols:
        op.add_column("dogs", sa.Column("imu_end_date", sa.Date(), nullable=True, comment="项圈停止佩戴日期（同设备换狗用）"))

    # 1. 保留编号 14「久久」，标上停用日期 2026-11-27
    conn.execute(
        sa.text(
            "UPDATE dogs SET imu_end_date = '2026-11-27', "
            "remark = COALESCE(NULLIF(remark, ''), '2026-11-28 送医治疗，4号笼换富贵') "
            "WHERE dog_code = '14' AND imu_end_date IS NULL"
        )
    )

    # 2. 新建编号 17「富贵」（2026-11-28 起接管 IMU15,IMU16）
    exists = conn.execute(sa.text("SELECT id FROM dogs WHERE dog_code = '17' LIMIT 1")).fetchone()
    if exists is None:
        conn.execute(
            sa.text(
                "INSERT INTO dogs (dog_code, name, imu, site, aliases, imu_start_date, remark) "
                "VALUES ('17', '富贵', 'IMU15,IMU16', '佛山博朗旺狗场', '4号笼', '2026-11-28', '2026-11-28 接替久久入住4号笼，档案信息待补充')"
            )
        )

    # 3. 将 2026-11-28 及以后已导入的 IMU15/16 样本归属切给富贵
    row_jj = conn.execute(sa.text("SELECT id FROM dogs WHERE dog_code = '14' LIMIT 1")).fetchone()
    row_fg = conn.execute(sa.text("SELECT id FROM dogs WHERE dog_code = '17' LIMIT 1")).fetchone()
    if row_jj and row_fg:
        conn.execute(
            sa.text(
                "UPDATE samples SET dog_id = :fg_id "
                "WHERE dog_id = :jj_id "
                "AND (sample_code REGEXP '2026112[89]|2026113[01]|202612[0-9]{2}|202[7-9][0-9]{4}')"
            ),
            {"fg_id": row_fg[0], "jj_id": row_jj[0]},
        )


def downgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    cols = {c["name"] for c in insp.get_columns("dogs")}
    if "imu_end_date" in cols:
        op.drop_column("dogs", "imu_end_date")
    if "imu_start_date" in cols:
        op.drop_column("dogs", "imu_start_date")
