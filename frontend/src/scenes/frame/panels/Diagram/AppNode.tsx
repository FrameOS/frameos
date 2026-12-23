import { BindLogic, useActions, useValues } from 'kea'
import { NodeProps, Handle, Position, NodeResizer, useUpdateNodeInternals } from 'reactflow'
import { AppNodeData, DispatchNodeData } from '../../../../types'
import clsx from 'clsx'
import { RevealDots } from '../../../../components/Reveal'
import { diagramLogic } from './diagramLogic'
import { TextInput } from '../../../../components/TextInput'
import { Select } from '../../../../components/Select'
import { selectFieldOptions } from '../../../../utils/selectOptions'
import { fieldPlaceholder } from '../../../../utils/settingsKey'
import React, { useEffect, useState } from 'react'
import { TextArea } from '../../../../components/TextArea'
import { frameEditorsLogic } from '../../frameEditorsLogic'
import { DropdownMenu } from '../../../../components/DropdownMenu'
import { buttonColor } from '../../../../components/Button'
import { Markdown } from '../../../../components/Markdown'
import {
  ClipboardDocumentIcon,
  DocumentDuplicateIcon,
  InformationCircleIcon,
  PencilSquareIcon,
  TrashIcon,
} from '@heroicons/react/24/solid'
import { appNodeLogic } from './appNodeLogic'
import { NodeCache } from './NodeCache'
import { CodeArg } from './CodeArg'
import { newNodePickerLogic } from './newNodePickerLogic'
import { pickerHandleProps } from './handleA11y'
import { booleanFieldValue } from '../../../../utils/booleanField'
import { FieldTypeTag } from '../../../../components/FieldTypeTag'
import { Tooltip } from '../../../../components/Tooltip'
import { FontSelect } from '../../../../components/FontSelect'
import { PathInput } from '../Assets/PathInput'
import { ColorInput } from '../../../../components/ColorInput'
import { NodeZoomLabel } from './NodeZoomLabel'
import { isInFrameAdminMode } from '../../../../utils/frameAdmin'
import { ReactJsonComponent as ReactJson } from '../../../../utils/reactJsonView'

export function AppNode({ id, isConnectable }: NodeProps<AppNodeData | DispatchNodeData>): JSX.Element {
  const { frameId, sceneId, sceneOptions, convertingSceneId } = useValues(diagramLogic)
  const { updateNodeConfig, copyAppJSON, duplicateNode, deleteApp, forkSceneApp, convertSceneToInterpreted } =
    useActions(diagramLogic)
  const { openAppModal } = useActions(frameEditorsLogic)
  const appNodeLogicProps = { frameId, sceneId, nodeId: id }
  const {
    node,
    nodeEdges,
    isDispatch,
    isScene,
    name,
    appMenuEditLabel,
    fields,
    isCustomApp,
    isSceneApp,
    isJavaScriptSceneApp,
    isJavaScriptApp,
    isNimApp,
    isLegacyNimApp,
    isDataApp,
    configJsonError,
    output,
    isSelected,
    codeArgs,
    fieldInputFields,
    nodeOutputFields,
    showOutput,
    showNextPrev,
    runtimeNodeError,
  } = useValues(appNodeLogic(appNodeLogicProps))
  const data: AppNodeData = (node?.data as AppNodeData) ?? ({ keyword: '', config: {} } satisfies AppNodeData)
  const { select } = useActions(appNodeLogic(appNodeLogicProps))
  const { openNewNodePicker } = useActions(newNodePickerLogic({ sceneId, frameId }))
  const [secretRevealed, setSecretRevealed] = useState<Record<string, boolean>>({})
  // Handles follow the app's fields and output (a config.json edit, a scene
  // app fork): re-measure after the commit that renders a changed set, or an
  // edge into a new handle has no anchor until something else re-measures.
  const updateNodeInternals = useUpdateNodeInternals()
  const handleKey = [
    showNextPrev ? 'flow' : '',
    showOutput ? String(output?.length ?? 0) : '',
    ...(fields ?? []).map((field) => ('name' in field ? `${field.name}:${field.type}` : '')),
  ].join('|')
  useEffect(() => {
    updateNodeInternals(id)
  }, [updateNodeInternals, id, handleKey])
  const hideReadOnlyNimAppAction = isInFrameAdminMode() && isNimApp
  const runtimeErrorTitle = runtimeNodeError ? `${runtimeNodeError.event}: ${runtimeNodeError.message}` : undefined
  const runtimeErrorClassName = runtimeNodeError ? 'border-red-500 shadow-red-500/80 ring-2 ring-red-500/70' : null

  const backgroundClassName = clsx(
    'frameos-diagram-node shadow-lg border-2',
    isSelected
      ? 'frameos-diagram-node-selected'
      : isDispatch
        ? 'border-orange-900 shadow-orange-700/50 '
        : isCustomApp || isSceneApp
          ? 'border-teal-900 shadow-teal-700/50 '
          : isDataApp
            ? 'border-green-700 shadow-green-500/50 '
            : isScene
              ? 'frameos-diagram-node-scene '
              : 'border-sky-900 shadow-sky-700/50 ',
    runtimeErrorClassName
  )

  const titleBackground = isSelected
    ? 'frameos-diagram-title-selected'
    : isDispatch
      ? 'bg-orange-900'
      : isCustomApp || isSceneApp
        ? 'bg-teal-900'
        : isDataApp
          ? 'bg-green-700'
          : isScene
            ? 'frameos-diagram-title-scene'
            : 'bg-sky-900'

  const titleClassName = clsx(
    'frameos-node-title text-xl p-1 px-2 gap-2',
    titleBackground,
    'flex w-full justify-between items-center'
  )
  const appZoomLabel = <NodeZoomLabel label={name} backgroundClassName={titleBackground} />

  return (
    <BindLogic logic={appNodeLogic} props={appNodeLogicProps}>
      <div onClick={select} className={clsx(backgroundClassName, 'relative')} title={runtimeErrorTitle}>
        <NodeResizer minWidth={200} minHeight={130} />
        <div className={titleClassName}>
          {showNextPrev ? (
            <Handle
              // PrevNodeHandle
              type="target"
              position={Position.Left}
              id="prev"
              {...pickerHandleProps('Previous node')}
              style={{
                position: 'relative',
                transform: 'none',
                left: 0,
                top: 0,
                width: 20,
                height: 20,
                background: 'rgba(180, 180, 180, 0.8)',
                borderBottomLeftRadius: 0,
                borderTopLeftRadius: 0,
              }}
              isConnectable={isConnectable}
              onClick={(e) => {
                e.stopPropagation()
                openNewNodePicker(
                  e.clientX, // screenX
                  e.clientY, // screenY
                  (node?.position.x || 0) - 200, // diagramX
                  (node?.position.y || 0) + 20 + Math.random() * 60 - 30, // diagramY
                  id, // nodeId
                  'prev', // handleId
                  'target' // handleType
                )
              }}
            />
          ) : null}
          <div className="flex-1 flex items-center gap-2 min-w-0">
            <span className="truncate">
              {name}
              {isSceneApp ? (isJavaScriptApp ? '' : ' (scene)') : isCustomApp ? ' (edited)' : ''}
            </span>
            {isLegacyNimApp ? (
              <span
                className="text-[10px] leading-tight px-1 py-0.5 rounded bg-amber-200 text-amber-950 whitespace-nowrap inline-flex items-center gap-1.5"
                title="This app only has Nim sources: nothing runs them since FrameOS 2026.12.0 removed compiled scenes, so it does nothing until converted. Convert ports the whole scene (this app and every other Nim node and app in it) to JavaScript, in place, unsaved."
              >
                Legacy Nim
                <button
                  type="button"
                  className="rounded bg-amber-950 px-1.5 py-px font-semibold text-amber-50 hover:bg-amber-800 disabled:opacity-60"
                  disabled={convertingSceneId === sceneId}
                  onClick={(e) => {
                    e.stopPropagation()
                    convertSceneToInterpreted(sceneId)
                  }}
                >
                  {convertingSceneId === sceneId ? 'Converting…' : 'Convert scene'}
                </button>
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1">
            {isJavaScriptApp ? (
              <button
                type="button"
                title={appMenuEditLabel}
                aria-label={appMenuEditLabel}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  openAppModal(sceneId, id, data)
                }}
                className={clsx(
                  buttonColor('none'),
                  'inline-flex justify-center px-1 py-1 text-sm font-medium rounded-md focus:outline-none shadow-sm'
                )}
              >
                <PencilSquareIcon className="w-5 h-5" aria-hidden="true" />
              </button>
            ) : null}
            <DropdownMenu
              className="w-fit"
              buttonColor="none"
              horizontal
              items={[
                ...(isDispatch || isScene || hideReadOnlyNimAppAction
                  ? []
                  : [
                      {
                        label: appMenuEditLabel,
                        // Over the scene, in a modal: the diagram stays where it was.
                        onClick: () => openAppModal(sceneId, id, data),
                        icon: <PencilSquareIcon className="w-5 h-5" />,
                      },
                      ...(isSceneApp && !isJavaScriptSceneApp
                        ? [
                            {
                              label: 'Fork App',
                              onClick: () => forkSceneApp(id),
                              icon: <DocumentDuplicateIcon className="w-5 h-5" />,
                            },
                          ]
                        : []),
                    ]),
                {
                  label: 'Copy as JSON',
                  onClick: () => copyAppJSON(id),
                  icon: <ClipboardDocumentIcon className="w-5 h-5" />,
                },
                {
                  label: 'Duplicate',
                  onClick: () => duplicateNode(id),
                  icon: <DocumentDuplicateIcon className="w-5 h-5" />,
                },
                {
                  label: 'Delete Node',
                  onClick: () => deleteApp(id),
                  icon: <TrashIcon className="w-5 h-5" />,
                },
              ]}
            />
          </div>
          {showNextPrev ? (
            <Handle
              // NextNodeHandle
              type="source"
              position={Position.Right}
              id="next"
              {...pickerHandleProps('Next node')}
              style={{
                position: 'relative',
                transform: 'none',
                width: 20,
                height: 20,
                right: 0,
                top: 0,
                background: 'rgba(200, 200, 200, 0.8)',
                borderBottomLeftRadius: 0,
                borderTopLeftRadius: 0,
              }}
              isConnectable={isConnectable}
              onClick={(e) => {
                e.stopPropagation()
                openNewNodePicker(
                  e.clientX, // screenX
                  e.clientY, // screenY
                  (node?.position.x || 0) + (node?.width || 300) + 100 + Math.random() * 60, // diagramX
                  (node?.position.y || 0) + 20 + Math.random() * 60 - 30, // diagramY
                  id, // nodeId
                  'next', // handleId
                  'source' // handleType
                )
              }}
            />
          ) : null}
        </div>
        <div className="relative">
          {configJsonError !== null ? (
            <div className="text-red-400 p-1">
              Error parsing config.json:
              <br />
              {configJsonError}
            </div>
          ) : null}
          {fields && fields.length > 0 ? (
            <div className="p-1">
              <table className="table-auto border-separate border-spacing-x-1 border-spacing-y-0.5 w-full">
                <tbody>
                  {fields.map((field, i) => {
                    const hasChangedValue =
                      'name' in field &&
                      (codeArgs.includes(field.name) ||
                        fieldInputFields.includes(field.name) ||
                        nodeOutputFields.includes(field.name) ||
                        (data.config && field.name in data.config && data.config[field.name] !== field.value))

                    const isFieldWithInput =
                      'name' in field &&
                      field.type !== 'node' &&
                      field.type !== 'image' &&
                      !codeArgs.includes(field.name) &&
                      !fieldInputFields.includes(field.name)

                    return (
                      <React.Fragment key={i}>
                        {'markdown' in field ? (
                          <tr>
                            <td className="font-sm frameos-node-muted-text" colSpan={4}>
                              <Markdown value={field.markdown} />
                            </td>
                          </tr>
                        ) : (
                          <tr>
                            <td>
                              {field.type !== 'node' ? (
                                <Handle
                                  // AppInputHandle
                                  type="target"
                                  position={Position.Left}
                                  id={`fieldInput/${field.name}`}
                                  {...pickerHandleProps(`Input: ${field.label ?? field.name}`)}
                                  style={{
                                    position: 'relative',
                                    transform: 'none',
                                    left: 0,
                                    top: 0,
                                    background: 'black',
                                    borderColor: 'white',
                                  }}
                                  isConnectable
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    const existingNodeCount = nodeEdges.filter((edge) =>
                                      edge.targetHandle?.startsWith('fieldInput/')
                                    ).length
                                    openNewNodePicker(
                                      e.clientX, // screenX
                                      e.clientY, // screenY
                                      (node?.position.x || 0) - existingNodeCount * 20, // diagramX
                                      (node?.position.y || 0) - 40 - existingNodeCount * 150, // diagramY
                                      id, // nodeId
                                      `fieldInput/${field.name}`, // handleId
                                      'target' // handleType
                                    )
                                  }}
                                />
                              ) : null}
                            </td>
                            <td
                              className={clsx(
                                'font-sm frameos-node-muted-text',
                                field.type === 'node' ||
                                  codeArgs.includes(field.name) ||
                                  fieldInputFields.includes(field.name) ||
                                  nodeOutputFields.includes(field.name)
                                  ? 'w-full'
                                  : ''
                              )}
                              title={
                                data.config && field.name in data.config && data.config[field.name] !== field.value
                                  ? `${field.name} has been modified`
                                  : undefined
                              }
                              colSpan={
                                field.type === 'node' ||
                                field.type === 'image' ||
                                codeArgs.includes(field.name) ||
                                fieldInputFields.includes(field.name)
                                  ? 2
                                  : 1
                              }
                            >
                              <div
                                className={clsx(
                                  'flex items-center gap-1',
                                  !codeArgs.includes(field.name) &&
                                    !fieldInputFields.includes(field.name) &&
                                    field.type !== 'image'
                                    ? 'justify-between'
                                    : ''
                                )}
                              >
                                <div title={field.type} className={hasChangedValue ? 'underline font-bold' : ''}>
                                  {field.label ?? field.name}
                                  {field.hint ? (
                                    <Tooltip
                                      title={<Markdown value={field.hint} />}
                                      containerClassName="ml-1 inline-block align-sub"
                                    >
                                      <InformationCircleIcon
                                        className="frameos-node-muted-text h-4 w-4"
                                        aria-label="Info"
                                      />
                                    </Tooltip>
                                  ) : null}
                                </div>
                                {field.type === 'node' ? (
                                  <div className="flex items-center gap-2">
                                    <FieldTypeTag type={field.type} className={hasChangedValue ? 'font-bold' : ''} />
                                    <Handle
                                      type="source"
                                      position={Position.Right}
                                      id={`field/${field.name}`}
                                      {...pickerHandleProps(`Next node for ${field.label ?? field.name}`)}
                                      style={{
                                        position: 'relative',
                                        transform: 'none',
                                        right: 0,
                                        top: 0,
                                        background: '#cccccc',
                                        borderBottomLeftRadius: 0,
                                        borderTopLeftRadius: 0,
                                      }}
                                      isConnectable={isConnectable}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        const existingNodeCount = nodeEdges.filter((edge) =>
                                          edge.targetHandle?.startsWith('fieldInput/')
                                        ).length
                                        openNewNodePicker(
                                          e.clientX, // screenX
                                          e.clientY, // screenY
                                          (node?.position.x || 0) + (node?.width || 300) + 20 + Math.random() * 30, // diagramX
                                          (node?.position.y || 0) + 30 + Math.random() * 80, // diagramY
                                          id, // nodeId
                                          `field/${field.name}`, // handleId
                                          'source' // handleType
                                        )
                                      }}
                                    />
                                  </div>
                                ) : field.type !== 'boolean' ? (
                                  <FieldTypeTag type={field.type} />
                                ) : null}
                              </div>
                            </td>
                            {isFieldWithInput ? (
                              <td className="cursor-text">
                                {field.secret &&
                                !secretRevealed[field.name] &&
                                !(field.settingsKey && !(data.config?.[field.name] ?? field.value)) ? (
                                  <RevealDots
                                    onClick={() => setSecretRevealed({ ...secretRevealed, [field.name]: true })}
                                  />
                                ) : field.type === 'font' ? (
                                  <FontSelect
                                    theme="node"
                                    value={
                                      (data.config && field.name in data.config
                                        ? data.config[field.name]
                                        : field.value) || ''
                                    }
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                  />
                                ) : field.type === 'path' ? (
                                  <PathInput
                                    theme="node"
                                    frameId={frameId}
                                    placeholder={fieldPlaceholder(field)}
                                    pick={field.pick}
                                    extensions={field.extensions}
                                    value={String(
                                      (data.config && field.name in data.config
                                        ? data.config[field.name]
                                        : field.value) ?? ''
                                    )}
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                  />
                                ) : field.type === 'select' ? (
                                  <Select
                                    theme="node"
                                    value={
                                      data.config && field.name in data.config ? data.config[field.name] : field.value
                                    }
                                    options={selectFieldOptions(field.options)}
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                  />
                                ) : field.type === 'scene' ? (
                                  <Select
                                    theme="node"
                                    value={
                                      data.config && field.name in data.config ? data.config[field.name] : field.value
                                    }
                                    options={sceneOptions}
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                  />
                                ) : field.type === 'text' ? (
                                  <TextArea
                                    theme="node"
                                    placeholder={fieldPlaceholder(field)}
                                    value={String(
                                      (data.config && field.name in data.config
                                        ? data.config[field.name]
                                        : field.value) ?? ''
                                    )}
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                    rows={field.rows ?? 3}
                                  />
                                ) : field.type === 'boolean' ? (
                                  <input
                                    type="checkbox"
                                    aria-label={field.label ?? field.name}
                                    checked={booleanFieldValue(
                                      data.config && field.name in data.config ? data.config[field.name] : field.value
                                    )}
                                    onChange={(e) =>
                                      updateNodeConfig(id, field.name, e.target.checked ? 'true' : 'false')
                                    }
                                  />
                                ) : field.type === 'color' ? (
                                  <ColorInput
                                    theme="node"
                                    placeholder={fieldPlaceholder(field)}
                                    value={String(
                                      (data.config && field.name in data.config
                                        ? data.config[field.name]
                                        : field.value) ?? ''
                                    )}
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                    className="!min-w-[50px]"
                                  />
                                ) : field.type === 'date' ? (
                                  <TextInput
                                    theme="node"
                                    type="date"
                                    placeholder={fieldPlaceholder(field)}
                                    value={String(
                                      (data.config && field.name in data.config
                                        ? data.config[field.name]
                                        : field.value) ?? ''
                                    )}
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                  />
                                ) : (
                                  <TextInput
                                    theme="node"
                                    placeholder={fieldPlaceholder(field)}
                                    value={String(
                                      (data.config && field.name in data.config
                                        ? data.config[field.name]
                                        : field.value) ?? ''
                                    )}
                                    onChange={(value) => updateNodeConfig(id, field.name, value)}
                                    type={field.type === 'integer' || field.type === 'float' ? 'tel' : 'text'}
                                  />
                                )}
                              </td>
                            ) : null}
                          </tr>
                        )}
                      </React.Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
          {output && output.length > 0 && showOutput ? (
            <div className={clsx(titleClassName, 'pb-0.5')}>
              <div className="flex gap-2 items-center">
                {output.map((out, i) => (
                  <div className="flex gap-1 items-center" key={i}>
                    <Handle
                      type="source"
                      position={Position.Bottom}
                      id={`fieldOutput`}
                      {...pickerHandleProps(`Output: ${out.name}`)}
                      style={{
                        position: 'relative',
                        transform: 'none',
                        left: 0,
                        top: 0,
                        background: 'black',
                        borderColor: 'white',
                      }}
                      isConnectable={isConnectable}
                      onClick={(e) => {
                        e.stopPropagation()
                        openNewNodePicker(
                          e.clientX, // screenX
                          e.clientY, // screenY
                          (node?.position.x || 0) + Math.random() * 60 - 10, // diagramX
                          (node?.position.y || 0) + (node?.height || 300) + Math.random() * 30 + 20, // diagramY
                          id, // nodeId
                          `fieldOutput`, // handleId
                          'source' // handleType
                        )
                      }}
                    />
                    <CodeArg codeArg={{ type: out.type, name: out.name }} />
                    {out.example
                      ? (() => {
                          let output = { [out.name]: out.example }
                          try {
                            output = JSON.parse(out.example)
                          } catch {}

                          return (
                            <Tooltip
                              title={
                                <div className="frameos-inset p-2">
                                  <div className="min-w-[40vw] w-[500px] max-w-[90vw] max-h-[60vh] overflow-auto">
                                    {ReactJson ? (
                                      <ReactJson
                                        collapsed={2}
                                        theme="ocean"
                                        src={output}
                                        name={`example output for ${out.name}`}
                                        enableClipboard={false}
                                        displayDataTypes={false}
                                      />
                                    ) : (
                                      <pre className="whitespace-pre-wrap text-xs">
                                        {JSON.stringify(output, null, 2)}
                                      </pre>
                                    )}
                                  </div>
                                </div>
                              }
                              containerClassName="flex"
                              className="frameos-node-muted-text ml-1 inline-flex rounded-full p-0.5 hover:text-white"
                              tooltipColor="gray"
                              noPadding
                              label="Example output"
                            >
                              <InformationCircleIcon className="w-4 h-4" aria-hidden="true" />
                            </Tooltip>
                          )
                        })()
                      : null}
                  </div>
                ))}
              </div>
              <NodeCache nodeType="app" />
            </div>
          ) : null}
        </div>
        {appZoomLabel}
      </div>
    </BindLogic>
  )
}
