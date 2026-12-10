"""add ai_model_label to annotation_label_items and ai_candidates

Revision ID: l9h6d3e7f1a8
Revises: k8g5c2d6e0f7
Create Date: 2026-12-08 10:13:00
"""

from alembic import op
import sqlalchemy as sa

revision = "l9h6d3e7f1a8"
down_revision = "k8g5c2d6e0f7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "annotation_label_items",
        sa.Column("ai_model_label", sa.String(40), nullable=True, comment="AI 预测来源模型简标，如 #60·严 / RF·严"),
    )
    op.add_column(
        "ai_candidates",
        sa.Column("ai_model_label", sa.String(40), nullable=True, comment="AI 候选来源模型简标，如 #60·严 / RF·严"),
    )


def downgrade() -> None:
    op.drop_column("ai_candidates", "ai_model_label")
    op.drop_column("annotation_label_items", "ai_model_label")
