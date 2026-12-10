"""dogs 表增加 location（笼位/房间），将别名里的「X号笼」迁出（深圳雷诺转为「X号房」）

Revision ID: j7f4b1c5d9e6
Revises: i6e3a0b4c8d5
"""

import sqlalchemy as sa
from alembic import op

revision = "j7f4b1c5d9e6"
down_revision = "i6e3a0b4c8d5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    cols = {c["name"] for c in insp.get_columns("dogs")}
    if "location" not in cols:
        op.add_column("dogs", sa.Column("location", sa.String(length=50), nullable=True, comment="笼位/房间，如 1号笼 / 1号房"))

    # 把误填在 aliases 里的「X号笼」迁到 location，并清空 aliases
    rows = conn.execute(sa.text("SELECT id, site, aliases, location FROM dogs")).fetchall()
    for did, site, aliases, loc in rows:
        al = (aliases or "").strip()
        if not al:
            continue
        if al.endswith("号笼") or al.endswith("号房"):
            new_loc = al.replace("号笼", "号房") if site == "深圳雷诺狗场" else al
            conn.execute(
                sa.text("UPDATE dogs SET location = :loc, aliases = NULL WHERE id = :id"),
                {"loc": loc or new_loc, "id": did},
            )


def downgrade() -> None:
    op.drop_column("dogs", "location")
