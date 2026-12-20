import "./index.scss";
import CheckBoxSettingItem from "../../components/CheckBoxSettingItem";
import InputSettingItem from "../../components/InputSettingItem";
import { useEffect, useState } from "react";
import { normalizeFileSize } from "@/common/normalize-util";
import { Trans, useTranslation } from "react-i18next";
import useAppConfig from "@/hooks/useAppConfig";
import { appUtil } from "@shared/utils/renderer";
import LastFmSettingItem from "../../components/LastFmSettingItem";
import MusicProfileSettingItem from "../../components/MusicProfileSettingItem";


interface IProxyStatus {
    enabled: boolean;
    proxyUrl: string | null;
    source: "manual" | "discovered" | "none";
    mode: "direct" | "fixed_servers" | "pac_script";
    directDomainCount: number;
    discovery: { address: string | null; source: string; at: number } | null;
    sources: Array<{
        id: "vkeys" | "kuwo-openapi" | "meting";
        healthy: boolean;
        unhealthy: boolean;
        lastCheckAt: number;
        lastError?: string;
    }>;
}

export default function Network() {
    const proxyEnabled = !!useAppConfig("network.proxy.enabled");
    const smartEnabled = useAppConfig("network.proxy.smartEnabled") !== false;

    const [cacheSize, setCacheSize] = useState(NaN);
    const [proxyStatus, setProxyStatus] = useState<IProxyStatus | null>(null);
    /** 自动检测代理的结果提示（null = 未点过或已重置） */
    const [autoDetectResult, setAutoDetectResult] = useState<string | null>(null);
    const [autoDetecting, setAutoDetecting] = useState(false);

    const { t } = useTranslation();

    useEffect(() => {
        appUtil.getCacheSize().then((res) => {
            setCacheSize(res);
        });
    }, []);

    useEffect(() => {
        let alive = true;
        const refresh = () => {
            appUtil.getProxyStatus().then((res) => {
                if (alive) setProxyStatus(res as IProxyStatus);
            }).catch(() => undefined);
        };
        refresh();
        const timer = window.setInterval(refresh, 10_000);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, [proxyEnabled, smartEnabled]);

    const discovered = proxyStatus?.discovery?.address;

    /**
     * 一键自动检测并应用本机代理。
     * 用户开了代理软件（Veee / Clash 等）时，无需手填 host/port。
     */
    const handleAutoDetect = async () => {
        setAutoDetecting(true);
        try {
            const result = await appUtil.autoDetectProxy();
            if (result?.enabled && result.proxyUrl) {
                setAutoDetectResult(
                    t("settings.network.auto_detect_ok", {
                        address: result.proxyUrl,
                    }),
                );
            } else {
                setAutoDetectResult(t("settings.network.auto_detect_none"));
            }
        } catch {
            setAutoDetectResult(t("settings.network.auto_detect_failed"));
        } finally {
            setAutoDetecting(false);
            // 状态面板刷新，让「当前模式」反映新结果
            appUtil.getProxyStatus().then((res) => {
                setProxyStatus(res as IProxyStatus);
            }).catch(() => undefined);
        }
    };

    return (
        <div className="setting-view--network-container">
            <CheckBoxSettingItem
                label={t("settings.network.smart_proxy")}
                keyPath="network.proxy.smartEnabled"
            ></CheckBoxSettingItem>
            <div className="proxy-status-panel">
                <div>
                    {t("settings.network.detected_proxy")}：
                    {discovered || t("settings.network.no_proxy")}
                </div>
                <div>
                    {t("settings.network.current_mode")}：
                    {proxyStatus ? t(`settings.network.mode_${proxyStatus.mode}`) : "-"}
                </div>
                {smartEnabled ? (
                    <div>
                        {t("settings.network.direct_domains")}：{proxyStatus?.directDomainCount ?? 0}
                    </div>
                ) : null}
                <div className="proxy-auto-detect-row">
                    <div
                        className="proxy-auto-detect-button"
                        role="button"
                        data-busy={autoDetecting}
                        onClick={() => {
                            if (!autoDetecting) {
                                void handleAutoDetect();
                            }
                        }}
                    >
                        {autoDetecting
                            ? t("settings.network.auto_detecting")
                            : t("settings.network.auto_detect")}
                    </div>
                    {autoDetectResult ? (
                        <div className="proxy-auto-detect-result">
                            {autoDetectResult}
                        </div>
                    ) : null}
                </div>
                <div className="source-health-line">
                    {t("settings.network.source_health")}：
                    {(proxyStatus?.sources || []).map((s) => (
                        <span
                            key={s.id}
                            className={
                                s.healthy
                                    ? "source-ok"
                                    : s.unhealthy
                                        ? "source-bad"
                                        : "source-unknown"
                            }
                            title={s.lastError || ""}
                        >
                            {s.id}{" "}
                            {s.healthy
                                ? t("settings.network.source_ok")
                                : s.unhealthy
                                    ? t("settings.network.source_bad")
                                    : t("settings.network.source_unknown")}
                        </span>
                    ))}
                </div>
            </div>

            <CheckBoxSettingItem
                label={t("settings.network.enable_network_proxy")}
                keyPath="network.proxy.enabled"
            ></CheckBoxSettingItem>

            <div className="proxy-container">
                <InputSettingItem
                    width="100%"
                    label={t("settings.network.host")}
                    disabled={!proxyEnabled}
                    keyPath="network.proxy.host"
                    trim
                ></InputSettingItem>
                <InputSettingItem
                    width="100%"
                    label={t("settings.network.port")}
                    disabled={!proxyEnabled}
                    keyPath="network.proxy.port"
                    trim
                ></InputSettingItem>
                <InputSettingItem
                    width="100%"
                    label={t("settings.network.username")}
                    disabled={!proxyEnabled}
                    keyPath="network.proxy.username"
                    trim
                ></InputSettingItem>
                <InputSettingItem
                    width="100%"
                    label={t("settings.network.password")}
                    type="password"
                    disabled={!proxyEnabled}
                    keyPath="network.proxy.password"
                    trim
                ></InputSettingItem>
            </div>

            <div className="setting-row network-cache-container">
                <Trans
                    i18nKey={"settings.network.local_cache"}
                    values={{
                        cacheSize: isNaN(cacheSize) ? "-" : normalizeFileSize(cacheSize),
                    }}
                ></Trans>
                <div
                    role="button"
                    data-type="normalButton"
                    onClick={() => {
                        setCacheSize(0);
                        appUtil.clearCache();
                    }}
                >
                    {t("settings.network.clear_cache")}
                </div>
            </div>

            <div className="network-lastfm-divider"></div>
            <div className="network-lastfm-title">
                {t("settings.network.lastfm_title")}
            </div>
            <LastFmSettingItem></LastFmSettingItem>

            <div className="network-lastfm-divider"></div>
            <div className="network-lastfm-title">
                {t("settings.network.music_profile_title")}
            </div>
            <MusicProfileSettingItem></MusicProfileSettingItem>
        </div>
    );
}
