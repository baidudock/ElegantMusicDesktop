import CheckBoxSettingItem from "../../components/CheckBoxSettingItem";
import ListBoxSettingItem from "../../components/ListBoxSettingItem";
import { useTranslation } from "react-i18next";
import { appWindowUtil } from "@shared/utils/renderer";
import { isWeb } from "@/renderer/utils/is-web";
import { setVisualizationOverlayVisible } from "@renderer/core/visualization/overlay-store";
import VisualizationUsage from "./components/VisualizationUsage";

/** 可选效果：random（每首歌随机轮换）+ 具体效果 */
const effectOptions = [
    "random",
    "bars",
    "oscilloscope",
    "spectrum",
    "particle",
    "geometry",
    "fluid",
    "battery",
    "fireworks",
    "wireframe",
    "scenery",
    "pulse",
    "tunnel",
    "kaleido",
    "ribbon",
    "aurora",
    "rays",
    "ripple",
    "neonTunnel",
    "silk",
    "starburst",
    "radialSpectrum",
    "waveRibbon",
    "spectrumFalls",
    "rosePattern",
    "phaseLissajous",
    "spectrumCity",
    "beatGrid",
    "liquidSurface",
    "orbitRings",
    "harmonicRings",
    "pitchTrails",
    "spectrumSphere",
];

export default function Visualization() {
    const { t } = useTranslation();

    return (
        <div className="setting-view--visualization-container">
            <CheckBoxSettingItem
                label={t(
                    isWeb()
                        ? "settings.visualization.enable_inline"
                        : "settings.visualization.enable",
                )}
                keyPath="visualization.enabled"
                onChange={(_evt, checked) => {
                    if (isWeb()) {
                        // 网页版没有独立窗口，开关控制的是页内浮层
                        setVisualizationOverlayVisible(checked);
                        return;
                    }
                    appWindowUtil.setVisualizationWindow(checked);
                }}
            ></CheckBoxSettingItem>
            <ListBoxSettingItem
                keyPath="visualization.effect"
                // settings.visualization.effect 下面是各效果的选项，本身是个对象，
                // 不能直接拿来当标签用
                label={t("settings.visualization.effect_label")}
                options={effectOptions}
                renderItem={(item) =>
                    t(`settings.visualization.effect.${item}`)
                }
            ></ListBoxSettingItem>
            {/* 只读展示：订阅埋点 Store，不写盘、不改音频链路、不提供清空入口 */}
            <VisualizationUsage></VisualizationUsage>
        </div>
    );
}
