import { ReactNode, useRef } from "react";
import { hideModal } from "../..";
import "./index.scss";
import SvgAsset from "@/renderer/components/SvgAsset";

interface IBaseModalProps {
    // 默认区域
    onDefaultClick?: () => void;
    // 点击默认区域时关闭
    defaultClose?: boolean;
    // 模糊
    withBlur?: boolean;
    children: ReactNode;
}

const baseId = "components--modal-base-container";

function Base(props: IBaseModalProps) {
    const {
        onDefaultClick,
        defaultClose = false,
        children,
        withBlur = true,
    } = props;

    const trapCloseRef = useRef(false);

    return (
        <div
            id={baseId}
            className={`components--modal-base animate__animated animate__fadeIn ${withBlur ? "blur10" : ""
            }`}
            role="button"
            onMouseDown={(e) => {
                if ((e.target as HTMLElement)?.id === baseId) {
                    trapCloseRef.current = true;
                } else {
                    trapCloseRef.current = false;
                }
            }}
            onMouseUp={(e) => {
                if ((e.target as HTMLElement)?.id === baseId && trapCloseRef.current) {
                    if (defaultClose) {
                        hideModal();
                    } else {
                        onDefaultClick?.();
                    }
                }
            }}
            onMouseLeave={() => {
                trapCloseRef.current = false;
            }}
            onMouseOut={() => {
                trapCloseRef.current = false;
            }}
        >
            {children}
        </div>
    );
}

interface IHeaderProps {
    children: ReactNode;
    /** 自定义关闭行为，默认关闭当前弹窗 */
    onClose?: () => void;
    /** 标题栏右侧的附加内容 */
    extra?: ReactNode;
}
function Header(props: IHeaderProps) {
    const { children, onClose, extra } = props;

    return (
        <div className="components--modal-base-header">
            {children}
            <div className="components--modal-base-header-right">
                {extra}
                <div
                    role="button"
                    className="components--modal-base-header-close opacity-button"
                    // 阻止 mousedown/mouseup 冒泡到遮罩层：遮罩用 target.id === baseId
                    // 判断「点击空白处关闭」，内部按钮的点击不应参与该判定，
                    // 否则在部分渲染层下 X 会被误判而失去关闭能力。
                    onMouseDown={(e) => e.stopPropagation()}
                    onMouseUp={(e) => e.stopPropagation()}
                    onClick={(e) => {
                        e.stopPropagation();
                        if (onClose) {
                            onClose();
                        } else {
                            hideModal();
                        }
                    }}
                >
                    <SvgAsset iconName="x-mark"></SvgAsset>
                </div>
            </div>
        </div>
    );
}

Base.Header = Header;
export default Base;
