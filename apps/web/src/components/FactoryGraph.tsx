import { Background, BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Panel, Position, ReactFlow, useReactFlow } from '@xyflow/react';
import type { Edge, EdgeProps, Node, NodeProps } from '@xyflow/react';
import type { FactoryGraphNode, FactoryGraphView } from '@fbs/engine';
import { useMemo } from 'react';
import '@xyflow/react/dist/style.css';
import { layoutFactoryGraph } from './factoryGraphLayout';
import type { SpoilageBlock } from '../catalog/spoilage';
import { useI18n } from '../i18n/I18nProvider';
import { useGameAssets } from '../graphics/GameAssets';
import { GameIcon } from './GameIcon';
import { Icon } from './Icon';
import { useBlockName } from './useBlockName';

type FlowNode = Node<{ node: FactoryGraphNode; active: boolean; spoilage?: SpoilageBlock }, 'factory'>;
type FlowEdge = Edge<{
  label: string;
  labelPosition: { x: number; y: number };
  path: string;
  labelClass: string;
}, 'material'>;
const fitOptions = { padding: 0.12, maxZoom: 1 };

function FactoryNodeCard({ data: { node, active, spoilage } }: NodeProps<FlowNode>) {
  const { t, item, number, percent } = useI18n();
  const blockName = useBlockName();
  const { graphics } = useGameAssets();
  const isBlock = node.kind === 'block';
  return (
    <div className={`factory-node factory-node--${node.kind}${active ? ' is-active' : ''}`}>
      {node.kind !== 'input' && <Handle type="target" position={Position.Left} />}
      {isBlock ? (
        <>
          <button type="button" className="factory-node-select" aria-pressed={active}>
            <span className="icon-label"><GameIcon graphics={graphics} id={graphics?.manifest.recipeIcons[node.label] ?? node.label} size={24} />{blockName(node.label)}</span>
          </button>
          <dl className="factory-node-metrics">
            {spoilage ? <>
              <div><dt>{t('spoilage.waiting')}</dt><dd>{t('spoilage.waitingValue', { count: number(spoilage.waiting), item: item(spoilage.fromItemId) })}</dd></div>
              <div><dt>{t('spoilage.time')}</dt><dd>{t('spoilage.seconds', { value: number(spoilage.spoilTimeSec) })}</dd></div>
            </> : <div><dt>{t('graph.machines')}</dt><dd>{number(node.metrics.machineCount)}</dd></div>}
            <div><dt>{t('graph.size')}</dt><dd>{number(node.width)} × {number(node.height)}</dd></div>
            {!spoilage && <div><dt>{t('graph.density')}</dt><dd>{percent(node.metrics.machineDensity)}</dd></div>}
            <div><dt>{t('graph.poles')}</dt><dd>{number(node.metrics.powerPoleCount)}</dd></div>
          </dl>
          <span className={`factory-validation ${node.valid ? 'success-text' : 'error-text'}`}>
            {t(node.valid ? 'graph.valid' : 'graph.invalid')}
          </span>
        </>
      ) : (
        <>
          <span className="factory-node-kind">{t(node.kind === 'input' ? 'graph.input' : node.surplus ? 'graph.surplus' : 'graph.output')}</span>
          <strong className="icon-label"><GameIcon graphics={graphics} id={node.itemId} size={22} />{item(node.itemId)}</strong>
          <span className={`material-${node.resourceType}`}>
            {number(node.ratePerSec)} {t(node.resourceType === 'fluid' ? 'unit.fluid' : 'unit.items')}
          </span>
        </>
      )}
      {node.kind !== 'output' && <Handle type="source" position={Position.Right} />}
    </div>
  );
}

function MaterialEdge({ id, data, style, markerEnd }: EdgeProps<FlowEdge>) {
  if (!data) return null;
  return (
    <>
      <BaseEdge id={id} path={data.path} style={style} markerEnd={markerEnd} />
      <EdgeLabelRenderer>
        <span className={`factory-edge-label ${data.labelClass}`}
          style={{ left: data.labelPosition.x, top: data.labelPosition.y }}>
          {data.label}
        </span>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { factory: FactoryNodeCard };
const edgeTypes = { material: MaterialEdge };

function GraphControls() {
  const { t } = useI18n();
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  return (
    <Panel position="bottom-right" className="factory-controls">
      <button type="button" className="icon-button" aria-label={t('graph.zoomIn')} title={t('graph.zoomIn')} onClick={() => void zoomIn()}><Icon name="plus" /></button>
      <button type="button" className="icon-button" aria-label={t('graph.zoomOut')} title={t('graph.zoomOut')} onClick={() => void zoomOut()}><Icon name="minus" /></button>
      <button type="button" className="quiet" onClick={() => void fitView({ ...fitOptions, duration: 180 })}>{t('graph.fit')}</button>
    </Panel>
  );
}

export function FactoryGraph({ factory, activeId, onSelect, onOpen, spoilage }: {
  factory: FactoryGraphView;
  activeId?: string;
  /** Spoilage step blocks by block ID. */
  spoilage?: ReadonlyMap<string, SpoilageBlock>;
  onSelect: (layoutId: string) => void;
  onOpen: (layoutId: string) => void;
}) {
  const { t, item, number } = useI18n();
  const placed = useMemo(() => layoutFactoryGraph(factory, ({ itemId, ratePerSec, resourceType }) =>
    t(resourceType === 'fluid' ? 'graph.edgeFluid' : 'graph.edgeItems', { item: item(itemId), rate: number(ratePerSec) })
  ), [factory, t, item, number]);
  const active = factory.nodes.find((node) => node.kind === 'block' && node.layoutId === activeId);
  const nodes: FlowNode[] = placed.nodes.map(({ node, position, width, height }) => ({
    id: node.id, type: 'factory', position, width, height, data: {
      node, active: node === active, ...(node.kind === 'block' && spoilage?.has(node.blockId) && { spoilage: spoilage.get(node.blockId)! })
    }
  }));
  const edges: FlowEdge[] = placed.edges.map(({ edge, ...drawing }) => {
    const highlighted = active?.id === edge.source || active?.id === edge.target;
    const fluid = edge.resourceType === 'fluid';
    const stroke = fluid ? (highlighted ? '#78e1ff' : '#5795ae') : (highlighted ? '#ffd09a' : '#ad855a');
    return {
      id: edge.id, type: 'material', source: edge.source, target: edge.target,
      data: { ...drawing, labelClass: `material-${edge.resourceType}${highlighted ? ' is-highlighted' : ''}` },
      style: { stroke, strokeWidth: highlighted ? 3 : 1.6, strokeDasharray: fluid ? '6 4' : undefined },
      markerEnd: { type: MarkerType.ArrowClosed, color: stroke },
      zIndex: highlighted ? 1 : 0
    };
  });

  return (
    <section className="factory-graph" aria-label={t('graph.aria')}>
      <header className="drawing-header graph-header">
        <ul className="factory-legend" aria-label={t('graph.flowTypes')}>
          <li className="material-item">{t('graph.solid')}</li>
          <li className="material-fluid">{t('graph.fluid')}</li>
        </ul>
        <button type="button" className="quiet" disabled={!activeId} onClick={() => activeId && onOpen(activeId)}>
          {t('graph.open')}
        </button>
      </header>
      <div className="factory-flow">
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
          colorMode="dark" fitView fitViewOptions={fitOptions} minZoom={0.05} maxZoom={2}
          nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
          nodesFocusable={false} edgesFocusable={false} zoomOnDoubleClick={false}
          onNodeClick={(_, { data }) => data.node.kind === 'block' && onSelect(data.node.layoutId)}
          onNodeDoubleClick={(_, { data }) => data.node.kind === 'block' && onOpen(data.node.layoutId)}>
          <Background gap={20} color="#302e2d" />
          <GraphControls />
        </ReactFlow>
      </div>
    </section>
  );
}
