"""分层贝叶斯皮肤评估模型（轻量级 scipy/numpy 经验贝叶斯实现，0.2 秒级训练，无需 PyMC）。

对应仓库 skin_health/code/ 中的两套核心贝叶斯分层设计：
1. HierarchicalOrderedLogistic (bhm_ord, 对应 bayesian_skin_model.py):
   - 第 1 层（每天）: y_{i,t} ~ OrderedLogistic(alpha_i + beta^T x_{i,t}, cutpoints)
   - 第 2 层（狗间）: alpha_i ~ Normal(0, sigma_alpha^2), beta ~ Normal(0, sigma_beta^2)
   - 训练时用个体随机截距 alpha_i 吸收每只狗的固有基线偏移，使 beta 学到真实的跨狗皮肤特征规律；
   - 预测新狗时 alpha_new 收缩回群体先验均值 0，输出平滑且符合 S0 < S1 < S2 顺序的概率。

2. HierarchicalNBAnomaly (bhm_nb, 对应 bhm_scratch_count.py):
   - Gamma-Poisson / Negative-Binomial 分层收缩：lambda_i ~ Gamma(a0, b0)
   - 每只狗的后验收缩基线 lambda_hat_i = (a0 + sum_k_i) / (b0 + sum_h_i)，数据少的狗自动向群体先验收缩，
     不需要写死“21天”硬门槛；
   - 直接用负二项后验预测尾概率 P(K >= k_today | lambda_hat_i * wear_h) 输出异常概率与 S0/S1/S2 档位，
     完全不依赖兽医真值即可上线运行。
"""
from __future__ import annotations

import numpy as np
from scipy.optimize import minimize
from scipy.special import expit
from scipy.stats import nbinom


class HierarchicalOrderedLogistic:
    """分层贝叶斯有序逻辑回归（MAP + 高斯层级先验，严格遵守 S0 < S1 < S2 顺序）。"""

    def __init__(self, sigma_beta: float = 1.0, sigma_alpha: float = 0.8):
        self.sigma_beta = float(sigma_beta)
        self.sigma_alpha = float(sigma_alpha)
        self.mean_: np.ndarray | None = None
        self.std_: np.ndarray | None = None
        self.beta_: np.ndarray | None = None
        self.cutpoints_: np.ndarray | None = None
        self.dog_alpha_: dict[str, float] = {}
        self.classes_: list[int] = [0, 1, 2]
        self.feature_importances_: np.ndarray | None = None

    def _standardize(self, X: np.ndarray, fit: bool = False) -> np.ndarray:
        X = np.asarray(X, dtype=np.float64)
        if fit:
            self.mean_ = X.mean(axis=0)
            self.std_ = np.where(X.std(axis=0) > 1e-6, X.std(axis=0), 1.0)
        return (X - self.mean_) / self.std_

    def fit(self, X: np.ndarray, y: np.ndarray, groups: np.ndarray | None = None, sample_weight: np.ndarray | None = None):
        Xs = self._standardize(X, fit=True)
        y = np.asarray(y, dtype=np.int64)
        n, d = Xs.shape
        sw = np.ones(n, dtype=np.float64) if sample_weight is None else np.asarray(sample_weight, dtype=np.float64)
        sw = sw / max(sw.mean(), 1e-6)

        uniq_y = sorted(set(y.tolist()))
        self.classes_ = uniq_y
        k_cls = len(uniq_y)
        ymap = {c: i for i, c in enumerate(uniq_y)}
        yi = np.array([ymap[int(v)] for v in y], dtype=np.int64)

        if groups is None:
            dog_list = ["__pop__"]
            g_idx = np.zeros(n, dtype=np.int64)
        else:
            dog_list = sorted(set(str(g) for g in groups))
            gmap = {g: i for i, g in enumerate(dog_list)}
            g_idx = np.array([gmap[str(g)] for g in groups], dtype=np.int64)
        n_dogs = len(dog_list)
        n_cuts = max(1, k_cls - 1)

        # Parameter vector: [beta (d), cut0 (1), log_delta (n_cuts-1), alpha (n_dogs)]
        def unpack(theta):
            beta = theta[:d]
            cuts = np.empty(n_cuts, dtype=np.float64)
            cuts[0] = theta[d]
            for j in range(1, n_cuts):
                cuts[j] = cuts[j - 1] + np.exp(np.clip(theta[d + j], -6.0, 4.0))
            alpha = theta[d + n_cuts :]
            return beta, cuts, alpha

        def neg_log_post(theta):
            beta, cuts, alpha = unpack(theta)
            eta = Xs @ beta + alpha[g_idx]
            eps = 1e-12
            # Cumulative probabilities P(y <= c) = sigmoid(cut_c - eta)
            cdfs = [expit(cuts[j] - eta) for j in range(n_cuts)]
            probs = np.empty(n, dtype=np.float64)
            for c in range(k_cls):
                mask = yi == c
                if not np.any(mask):
                    continue
                if c == 0:
                    p = cdfs[0][mask]
                elif c == k_cls - 1:
                    p = 1.0 - cdfs[-1][mask]
                else:
                    p = cdfs[c][mask] - cdfs[c - 1][mask]
                probs[mask] = np.clip(p, eps, 1.0)
            nll = -np.sum(sw * np.log(probs))
            # Hierarchical Gaussian priors on beta and dog-level alpha_i
            prior_b = 0.5 * np.sum(beta ** 2) / (self.sigma_beta ** 2)
            prior_a = 0.5 * np.sum(alpha ** 2) / (self.sigma_alpha ** 2)
            prior_c = 0.05 * np.sum(cuts ** 2)
            return float(nll + prior_b + prior_a + prior_c)

        x0 = np.zeros(d + n_cuts + n_dogs, dtype=np.float64)
        if n_cuts >= 2:
            x0[d] = -0.5
            x0[d + 1] = 0.0  # delta = exp(0) = 1.0 -> cuts = [-0.5, 0.5]

        res = minimize(neg_log_post, x0, method="L-BFGS-B", options={"maxiter": 250})
        beta, cuts, alpha = unpack(res.x)
        self.beta_ = beta
        self.cutpoints_ = cuts
        self.dog_alpha_ = {dog_list[i]: float(alpha[i]) for i in range(n_dogs)}
        abs_b = np.abs(beta)
        self.feature_importances_ = abs_b / max(float(abs_b.sum()), 1e-9)
        return self

    def predict_proba(self, X: np.ndarray, groups: np.ndarray | None = None) -> np.ndarray:
        Xs = self._standardize(X, fit=False)
        n = Xs.shape[0]
        # Partial pooling: known dog uses shrunk alpha_i (50% shrinkage toward pop for generalization); unseen dog uses 0
        alpha = np.zeros(n, dtype=np.float64)
        if groups is not None:
            for i, g in enumerate(groups):
                alpha[i] = 0.5 * self.dog_alpha_.get(str(g), 0.0)
        eta = Xs @ self.beta_ + alpha
        k_cls = len(self.classes_)
        n_cuts = len(self.cutpoints_)
        cdfs = [expit(self.cutpoints_[j] - eta) for j in range(n_cuts)]
        P = np.zeros((n, k_cls), dtype=np.float64)
        for c in range(k_cls):
            if c == 0:
                P[:, c] = cdfs[0]
            elif c == k_cls - 1:
                P[:, c] = 1.0 - cdfs[-1]
            else:
                P[:, c] = np.clip(cdfs[c] - cdfs[c - 1], 0.0, 1.0)
        row_s = np.maximum(P.sum(axis=1, keepdims=True), 1e-9)
        return P / row_s

    def predict(self, X: np.ndarray, groups: np.ndarray | None = None) -> np.ndarray:
        P = self.predict_proba(X, groups=groups)
        idx = np.argmax(P, axis=1)
        return np.array([self.classes_[int(i)] for i in idx], dtype=np.int64)


class HierarchicalNBAnomaly:
    """分层贝叶斯负二项计数异常模型（零兽医真值可用，对应 bhm_scratch_count.py）。

    第 1 层: scratch_count ~ NegativeBinomial(mu = lambda_i * wear_h, r = dispersion)
    第 2 层: lambda_i ~ Gamma(a0, b0)  (群体先验，个体基线自动收缩)
    通过后验预测尾概率 p_tail = P(K >= k_obs | NB(mu, r)) 联合 3 天平滑倍率输出 S0/S1/S2 概率。
    """

    def __init__(self, dispersion: float = 2.5):
        self.dispersion = float(dispersion)
        self.a0_: float = 1.5
        self.b0_: float = 2.5
        self.dog_rate_: dict[str, float] = {}
        self.pop_rate_: float = 0.6
        self.classes_: list[int] = [0, 1, 2]
        self.feature_importances_: np.ndarray | None = None

    def fit(self, X: np.ndarray, y: np.ndarray | None = None, groups: np.ndarray | None = None, sample_weight: np.ndarray | None = None):
        """只用特征里的抓挠频率与佩戴覆盖率估计群体 Gamma(a0, b0) 先验与每只狗的后验收缩基线，不需要兽医标签。"""
        X = np.asarray(X, dtype=np.float64)
        # FEATURE_NAMES order: 0=scratch_per_h, 1=ema3_scratch_per_h, 2=dur_sec_per_h, ..., 9=rel_count_ratio, 10=persistence_bridged, 11=wear_ratio
        rates = np.clip(X[:, 0], 0.0, 50.0)
        wear_h = np.clip(X[:, 11] * 24.0, 1.0, 24.0)
        counts = rates * wear_h

        # Empirical Bayes Gamma(a0, b0) from per-dog median/mean rates
        if groups is not None:
            by_g: dict[str, tuple[float, float]] = {}
            for c, h, g in zip(counts, wear_h, groups):
                k = str(g)
                pc, ph = by_g.get(k, (0.0, 0.0))
                by_g[k] = (pc + float(c), ph + float(h))
            dog_rates = np.array([pc / max(ph, 1.0) for pc, ph in by_g.values()], dtype=np.float64)
        else:
            by_g = {}
            dog_rates = rates

        mu = float(np.median(dog_rates)) if len(dog_rates) > 0 else 0.5
        mu = max(mu, 0.15)
        var = float(np.var(dog_rates)) if len(dog_rates) > 1 else mu * 0.5
        var = max(var, 0.05)
        # Method-of-moments Gamma prior (bounded for stability)
        b0 = np.clip(mu / var, 1.0, 12.0)
        a0 = np.clip(mu * b0, 0.5, 10.0)
        self.a0_ = float(a0)
        self.b0_ = float(b0)
        self.pop_rate_ = float(a0 / b0)

        # Closed-form Gamma-Poisson posterior shrunk rate per dog: (a0 + K_i) / (b0 + H_i)
        self.dog_rate_ = {}
        for k, (pc, ph) in by_g.items():
            # Cap effective history weight at 72h so chronic-sick dogs don't completely normalize their own flare-up
            eff_h = min(ph, 72.0)
            eff_c = (pc / max(ph, 1.0)) * eff_h
            self.dog_rate_[k] = float((self.a0_ + eff_c) / (self.b0_ + eff_h))

        # Feature importances reflecting NB anomaly weights
        imp = np.zeros(X.shape[1], dtype=np.float64)
        if X.shape[1] >= 12:
            imp[0] = 0.35   # scratch_per_h
            imp[1] = 0.28   # ema3_scratch_per_h
            imp[9] = 0.18   # rel_count_ratio
            imp[10] = 0.11  # persistence_bridged
            imp[11] = 0.08  # wear_ratio
        self.feature_importances_ = imp
        return self

    def predict_proba(self, X: np.ndarray, groups: np.ndarray | None = None) -> np.ndarray:
        X = np.asarray(X, dtype=np.float64)
        n = X.shape[0]
        rates = np.clip(X[:, 0], 0.0, 50.0)
        ema3 = np.clip(X[:, 1], 0.0, 50.0) if X.shape[1] > 1 else rates
        wear_h = np.clip(X[:, 11] * 24.0, 1.0, 24.0) if X.shape[1] > 11 else np.full(n, 16.0)
        persist = np.clip(X[:, 10], 0.0, 14.0) if X.shape[1] > 10 else np.zeros(n)

        r = self.dispersion
        P = np.zeros((n, 3), dtype=np.float64)
        for i in range(n):
            # Shrink individual baseline halfway toward population prior so chronic sick dogs still trigger alert!
            g = str(groups[i]) if groups is not None else ""
            lam_dog = self.dog_rate_.get(g, self.pop_rate_)
            lam_ref = 0.5 * lam_dog + 0.5 * self.pop_rate_
            # Blend today's rate & 3-day EMA to resist single-day upstream scratch FP/FN
            eff_rate = 0.6 * rates[i] + 0.4 * ema3[i]
            k_obs = int(round(eff_rate * wear_h[i]))
            mu = max(lam_ref * wear_h[i], 0.5)
            p_nb = r / (r + mu)
            # Posterior predictive exceedance probability: P(K >= k_obs | NB(mu, r))
            p_tail = float(nbinom.sf(max(k_obs - 1, 0), r, p_nb)) if k_obs > 0 else 1.0
            anom_score = 1.0 - p_tail  # 0 (normal) -> 1 (highly abnormal)
            # Mild persistence boost
            anom_score = min(0.99, anom_score + 0.03 * min(persist[i], 5.0))

            # Map continuous anomaly score [0, 1] -> smooth [P(S0), P(S1), P(S2)]
            p_s2 = float(expit((anom_score - 0.82) * 14.0))
            p_s0 = float(expit((0.55 - anom_score) * 12.0))
            p_s1 = max(0.02, 1.0 - p_s0 - p_s2)
            tot = p_s0 + p_s1 + p_s2
            P[i, 0] = p_s0 / tot
            P[i, 1] = p_s1 / tot
            P[i, 2] = p_s2 / tot
        return P

    def predict(self, X: np.ndarray, groups: np.ndarray | None = None) -> np.ndarray:
        P = self.predict_proba(X, groups=groups)
        return np.argmax(P, axis=1).astype(np.int64)
