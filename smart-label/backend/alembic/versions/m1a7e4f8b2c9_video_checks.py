"""video_checks: 每个视频文件的黑屏检测结果

Revision ID: m1a7e4f8b2c9
Revises: l9h6d3e7f1a8
Create Date: 2026-12-10 23:30:00
"""

from alembic import op
import sqlalchemy as sa

revision = "m1a7e4f8b2c9"
down_revision = "l9h6d3e7f1a8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "video_checks",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("path", sa.String(500), nullable=False, comment="跟 samples.video_camN_path 一样的相对路径"),
        sa.Column("file_size", sa.BigInteger(), nullable=True, comment="检测时的大小；变了就重查（还在录）"),
        sa.Column("verdict", sa.String(10), nullable=False, comment="ok / partial / blank / broken"),
        sa.Column("dark_frames", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("sampled", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("duration_sec", sa.Integer(), nullable=True),
        sa.Column("frames", sa.Text(), nullable=True, comment="JSON [[秒, 亮度均值, 亮度标准差], ...]"),
        sa.Column("error", sa.String(300), nullable=True),
        sa.Column("checked_at", sa.DateTime(), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("path", name="ux_video_checks_path"),
    )


def downgrade() -> None:
    op.drop_table("video_checks")
