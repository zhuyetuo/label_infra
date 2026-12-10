"""skin_faq_questions table for colleague Q&A collection on web test report

Revision ID: k8g5c2d6e0f7
Revises: j7f4b1c5d9e6
Create Date: 2026-12-07
"""
from alembic import op
import sqlalchemy as sa

revision = "k8g5c2d6e0f7"
down_revision = "j7f4b1c5d9e6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "skin_faq_questions",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("asker", sa.String(64), nullable=False, server_default="匿名同事"),
        sa.Column("question", sa.Text(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="open"),
        sa.Column("answer", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
    )


def downgrade() -> None:
    op.drop_table("skin_faq_questions")
