"""新增狗日常护理/治疗记录表（dog_care_events / dog_care_entries）并初始化博朗旺历史护理记录

Revision ID: i6e3a0b4c8d5
Revises: h5d2f9a3b7c4
"""

from datetime import date

import sqlalchemy as sa
from alembic import op

revision = "i6e3a0b4c8d5"
down_revision = "h5d2f9a3b7c4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    conn = op.get_bind()
    insp = sa.inspect(conn)
    tables = set(insp.get_table_names())

    if "dog_care_events" not in tables:
        op.create_table(
            "dog_care_events",
            sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
            sa.Column("site", sa.String(length=50), nullable=False, comment="场所，如 佛山博朗旺狗场"),
            sa.Column("event_date", sa.Date(), nullable=True, comment="执行日期，不确定时间可为空"),
            sa.Column("date_label", sa.String(length=40), nullable=True, comment="显示日期文案"),
            sa.Column("category", sa.String(length=30), nullable=True, comment="类别：药浴/驱虫/打针用药/洗澡/其他"),
            sa.Column("title", sa.String(length=200), nullable=False, comment="具体事项"),
            sa.Column("note", sa.String(length=500), nullable=True, comment="补充说明"),
            sa.Column("sort_order", sa.Integer(), server_default="0", nullable=False),
            sa.Column("created_by", sa.BigInteger(), nullable=True),
            sa.Column("created_at", sa.DateTime(), server_default=sa.text("now()"), nullable=False),
            sa.ForeignKeyConstraint(["created_by"], ["users.id"]),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_dog_care_events_site", "dog_care_events", ["site"])

    if "dog_care_entries" not in tables:
        op.create_table(
            "dog_care_entries",
            sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
            sa.Column("event_id", sa.BigInteger(), nullable=False),
            sa.Column("dog_id", sa.BigInteger(), nullable=False),
            sa.Column("done", sa.Boolean(), server_default="1", nullable=False),
            sa.Column("note", sa.String(length=200), nullable=True),
            sa.Column("updated_by", sa.BigInteger(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), server_default=sa.text("now()"), nullable=False),
            sa.ForeignKeyConstraint(["event_id"], ["dog_care_events.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["dog_id"], ["dogs.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["updated_by"], ["users.id"]),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("event_id", "dog_id", name="uq_dog_care_event_dog"),
        )
        op.create_index("ix_dog_care_entries_event_id", "dog_care_entries", ["event_id"])
        op.create_index("ix_dog_care_entries_dog_id", "dog_care_entries", ["dog_id"])

    # 幂等初始化「博朗旺犬日常护理记录」7 条历史数据
    existing_cnt = conn.execute(sa.text("SELECT COUNT(*) FROM dog_care_events")).scalar() or 0
    if existing_cnt == 0:
        site = "佛山博朗旺狗场"
        dog_rows = conn.execute(
            sa.text("SELECT id, name FROM dogs WHERE site = :site"), {"site": site}
        ).fetchall()
        name_to_id = {}
        for did, dname in dog_rows:
            if not dname:
                continue
            name_to_id[dname] = did
            if dname.endswith("1"):
                name_to_id[dname[:-1]] = did

        seed_events = [
            (None, "不确定时间", "驱虫", "驱虫", 10, ["奥迪", "小七", "旺财", "久久", "小白", "平安"]),
            (date(2026, 11, 23), "11.23左右", "洗澡", "洗澡", 20, ["奥迪", "小七", "旺财", "久久", "小白", "平安"]),
            (date(2026, 11, 27), "11.27", "药浴", "药浴", 30, ["奥迪", "小七", "旺财", "小白", "平安", "富贵"]),
            (date(2026, 11, 29), "11.29", "驱虫", "驱虫（巴士驱吡虫啉莫西克丁）", 40, ["奥迪", "小七", "旺财", "小白", "平安", "富贵"]),
            (date(2026, 11, 30), "11.30", "打针用药", "注射头孢", 50, ["奥迪", "小七", "旺财", "小白", "平安", "富贵"]),
            (date(2026, 12, 3), "12.3", "药浴", "药浴（双甲米+碘伏+妇炎洁）", 60, ["奥迪", "小七", "旺财", "小白", "平安", "富贵"]),
            (date(2026, 12, 6), "12.6", "药浴", "药浴（双甲米+碘伏+妇炎洁）", 70, ["奥迪", "小七", "旺财", "小白", "平安", "富贵"]),
        ]
        for ev_date, dlabel, cat, title, order_no, dog_names in seed_events:
            res = conn.execute(
                sa.text(
                    "INSERT INTO dog_care_events (site, event_date, date_label, category, title, sort_order) "
                    "VALUES (:site, :event_date, :date_label, :category, :title, :sort_order)"
                ),
                {
                    "site": site,
                    "event_date": ev_date,
                    "date_label": dlabel,
                    "category": cat,
                    "title": title,
                    "sort_order": order_no,
                },
            )
            ev_id = res.lastrowid
            for dn in dog_names:
                did = name_to_id.get(dn)
                if did:
                    conn.execute(
                        sa.text(
                            "INSERT INTO dog_care_entries (event_id, dog_id, done) VALUES (:eid, :did, 1)"
                        ),
                        {"eid": ev_id, "did": did},
                    )


def downgrade() -> None:
    op.drop_table("dog_care_entries")
    op.drop_table("dog_care_events")
