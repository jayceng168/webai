import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { Coordinates } from "./scoring";
import { validPoint } from "./scoring";

export default function PointMap({
  point,
  select,
}: {
  point?: Coordinates;
  select: (next: Coordinates) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const [error, setError] = useState(false);
  const initial = useRef(point);
  const change = useRef(select);
  change.current = select;
  useEffect(() => {
    const start = initial.current;
    const view = L.map(container.current!, {
      attributionControl: false,
      worldCopyJump: true,
      minZoom: 2,
      maxZoom: 19,
    }).setView(start ?? [34, 105], start ? 16 : 4);
    map.current = view;
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      referrerPolicy: "origin",
      crossOrigin: "anonymous",
      updateWhenIdle: true,
      keepBuffer: 1,
    })
      .on("tileerror", () => setError(true))
      .addTo(view);
    view.on("click", (event: L.LeafletMouseEvent) => {
      const { lat, lng } = event.latlng.wrap();
      if (validPoint({ lat, lng })) change.current({ lat, lng });
    });
    const observer = new ResizeObserver(() => view.invalidateSize());
    observer.observe(container.current!);
    return () => {
      observer.disconnect();
      view.remove();
      map.current = null;
    };
  }, []);
  useEffect(() => {
    if (!point || !map.current) return;
    const view = map.current;
    const marker = L.marker(point, {
      keyboard: false,
      interactive: false,
      icon: L.divIcon({ className: "point-pin", iconSize: [18, 18] }),
    }).addTo(view);
    if (!view.getBounds().contains(point)) view.setView(point, 16);
    return () => {
      marker.remove();
    };
  }, [point]);
  return (
    <>
      <div
        className="point-map"
        aria-label="点击地图选择拍摄位置"
        ref={container}
      />
      <small className="osm-credit">
        ©{" "}
        <a
          href="https://www.openstreetmap.org/copyright"
          rel="noreferrer"
          target="_blank"
        >
          OpenStreetMap 贡献者
        </a>{" "}
        · 拖动和缩放后，点击拍摄位置。
      </small>
      {error && (
        <p role="status">
          部分地图加载失败，请检查网络后重试；查址成功后请核对地址是否具体。
        </p>
      )}
    </>
  );
}
