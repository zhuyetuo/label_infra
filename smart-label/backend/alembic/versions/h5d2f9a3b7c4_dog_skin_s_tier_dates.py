"""dogs 表增加入库/最新皮肤评估日期（intake_skin_date / skin_level_date），并将皮肤等级统一迁移为 S0/S1/S2

Revision ID: h5d2f9a3b7c4
Revises: g4c1e8f2a9b3
"""

import sqlalchemy as sa
from alembic import op

revision = "h5d2f9a3b7c4"
down_revision = "g4c1e8f2a9b3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    cols = {c["name"] for c in insp.get_columns("dogs")}
    if "intake_skin_date" not in cols:
        op.add_column("dogs", sa.Column("intake_skin_date", sa.Date(), nullable=True, comment="入库皮肤评估日期"))
    if "skin_level_date" not in cols:
        op.add_column("dogs", sa.Column("skin_level_date", sa.Date(), nullable=True, comment="最新皮肤评估日期"))

    # 平滑迁移老的四档（正常/轻度/中度/重度）→ 统一的 S0/S1/S2 三档
    for col in ("intake_skin_level", "skin_level"):
        conn.execute(sa.text(f"UPDATE dogs SET {col} = 'S0' WHERE {col} = '正常'"))
        conn.execute(sa.text(f"UPDATE dogs SET {col} = 'S1' WHERE {col} = '轻度'"))
        conn.execute(sa.text(f"UPDATE dogs SET {col} = 'S2' WHERE {col} IN ('中度', '重度')"))


def downgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    cols = {c["name"] for c in insp.get_columns("dogs")}
    if "skin_level_date" in cols:
        op.drop_column("dogs", "skin_level_date")
    if "intake_skin_date" in cols:
        op.drop_column("dogs", "intake_skin_date")
