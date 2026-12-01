/* 由 tools/build-samples.js 从 samples/cases 生成，请勿手改 */
globalThis.BarrierSamples = {
  "layout_and_raw_hazards": {
    "name": "layout_and_raw_hazards",
    "heaps": [],
    "resources": [
      {
        "id": "img_rt",
        "type": "image",
        "mipLevels": 2,
        "arrayLayers": 1,
        "initialLayouts": [
          [
            "COLOR_ATTACHMENT"
          ],
          [
            "TRANSFER_DST"
          ]
        ]
      },
      {
        "id": "buf_u",
        "type": "buffer",
        "byteSize": 2048
      }
    ],
    "semaphores": [],
    "submissions": [
      {
        "id": "sub0",
        "queue": "graphics",
        "waits": [],
        "signals": [],
        "commands": [
          {
            "id": "op0",
            "type": "draw",
            "accesses": [
              {
                "resource": "img_rt",
                "mip": 0,
                "layer": 0,
                "stage": "COLOR_ATTACHMENT_OUTPUT",
                "access": "COLOR_ATTACHMENT_WRITE",
                "layout": "COLOR_ATTACHMENT"
              },
              {
                "resource": "buf_u",
                "offset": 0,
                "size": 1024,
                "stage": "VERTEX_SHADER",
                "access": "SHADER_READ"
              }
            ]
          },
          {
            "id": "op1",
            "type": "barrier",
            "srcStageMask": [
              "COLOR_ATTACHMENT_OUTPUT",
              "VERTEX_SHADER"
            ],
            "dstStageMask": [
              "FRAGMENT_SHADER",
              "TRANSFER"
            ],
            "memoryBarriers": [],
            "imageBarriers": [],
            "bufferBarriers": []
          },
          {
            "id": "op2",
            "type": "copy",
            "accesses": [
              {
                "resource": "buf_u",
                "offset": 0,
                "size": 1024,
                "stage": "TRANSFER",
                "access": "TRANSFER_WRITE"
              }
            ]
          },
          {
            "id": "op3",
            "type": "draw",
            "accesses": [
              {
                "resource": "img_rt",
                "mip": 0,
                "layer": 0,
                "stage": "FRAGMENT_SHADER",
                "access": "SHADER_READ",
                "layout": "SHADER_READ_ONLY"
              }
            ]
          }
        ]
      }
    ]
  },
  "out_of_order_timeline": {
    "name": "out_of_order_timeline",
    "heaps": [
      {
        "id": "shared_heap",
        "sizeBytes": 16384
      }
    ],
    "resources": [
      {
        "id": "buf_a",
        "type": "buffer",
        "byteSize": 4096,
        "heapId": "shared_heap",
        "heapOffset": 0
      },
      {
        "id": "buf_b",
        "type": "buffer",
        "byteSize": 4096,
        "heapId": "shared_heap",
        "heapOffset": 2048
      }
    ],
    "semaphores": [
      {
        "id": "tl_xfer",
        "initialValue": 0
      }
    ],
    "submissions": [
      {
        "id": "sub_gfx_wait_first",
        "queue": "graphics",
        "waits": [
          {
            "sem": "tl_xfer",
            "value": 2,
            "stage": "VERTEX_INPUT"
          }
        ],
        "signals": [],
        "commands": [
          {
            "id": "g0",
            "type": "draw",
            "accesses": [
              {
                "resource": "buf_a",
                "offset": 0,
                "size": 4096,
                "stage": "VERTEX_INPUT",
                "access": "VERTEX_ATTRIBUTE_READ"
              }
            ]
          }
        ]
      },
      {
        "id": "sub_xfer_signal_later",
        "queue": "transfer",
        "waits": [],
        "signals": [
          {
            "sem": "tl_xfer",
            "value": 2,
            "stage": "TRANSFER"
          }
        ],
        "commands": [
          {
            "id": "t0",
            "type": "copy",
            "accesses": [
              {
                "resource": "buf_a",
                "offset": 0,
                "size": 4096,
                "stage": "TRANSFER",
                "access": "TRANSFER_WRITE"
              }
            ]
          }
        ]
      }
    ]
  },
  "valid_chained_frame": {
    "name": "valid_chained_frame",
    "heaps": [
      {
        "id": "heap0",
        "sizeBytes": 1048576
      }
    ],
    "resources": [
      {
        "id": "img_albedo",
        "type": "image",
        "mipLevels": 2,
        "arrayLayers": 1,
        "initialLayouts": [
          [
            "UNDEFINED"
          ],
          [
            "UNDEFINED"
          ]
        ],
        "heapId": "heap0",
        "heapOffset": 0,
        "byteSize": 65536
      },
      {
        "id": "buf_particles",
        "type": "buffer",
        "byteSize": 4096,
        "heapId": "heap0",
        "heapOffset": 65536,
        "byteSizeHeap": 4096
      }
    ],
    "semaphores": [
      {
        "id": "sem_comp_to_gfx",
        "initialValue": 0
      }
    ],
    "submissions": [
      {
        "id": "sub_compute",
        "queue": "compute",
        "waits": [],
        "signals": [
          {
            "sem": "sem_comp_to_gfx",
            "value": 1,
            "stage": "COMPUTE_SHADER"
          }
        ],
        "commands": [
          {
            "id": "c0",
            "type": "dispatch",
            "accesses": [
              {
                "resource": "buf_particles",
                "offset": 0,
                "size": 4096,
                "stage": "COMPUTE_SHADER",
                "access": "SHADER_WRITE"
              }
            ]
          }
        ]
      },
      {
        "id": "sub_gfx",
        "queue": "graphics",
        "waits": [
          {
            "sem": "sem_comp_to_gfx",
            "value": 1,
            "stage": "VERTEX_SHADER"
          }
        ],
        "signals": [],
        "commands": [
          {
            "id": "g0",
            "type": "barrier",
            "srcStageMask": [
              "TOP_OF_PIPE"
            ],
            "dstStageMask": [
              "COLOR_ATTACHMENT_OUTPUT"
            ],
            "memoryBarriers": [],
            "imageBarriers": [
              {
                "resource": "img_albedo",
                "baseMip": 0,
                "mipCount": 1,
                "baseLayer": 0,
                "layerCount": 1,
                "oldLayout": "UNDEFINED",
                "newLayout": "COLOR_ATTACHMENT",
                "srcAccessMask": [],
                "dstAccessMask": [
                  "COLOR_ATTACHMENT_WRITE"
                ]
              }
            ],
            "bufferBarriers": []
          },
          {
            "id": "g1",
            "type": "draw",
            "accesses": [
              {
                "resource": "buf_particles",
                "offset": 0,
                "size": 4096,
                "stage": "VERTEX_SHADER",
                "access": "SHADER_READ"
              },
              {
                "resource": "img_albedo",
                "mip": 0,
                "layer": 0,
                "stage": "COLOR_ATTACHMENT_OUTPUT",
                "access": "COLOR_ATTACHMENT_WRITE",
                "layout": "COLOR_ATTACHMENT"
              }
            ]
          },
          {
            "id": "g2",
            "type": "barrier",
            "srcStageMask": [
              "COLOR_ATTACHMENT_OUTPUT"
            ],
            "dstStageMask": [
              "EARLY_FRAGMENT_TESTS"
            ],
            "memoryBarriers": [],
            "imageBarriers": [
              {
                "resource": "img_albedo",
                "baseMip": 0,
                "mipCount": 1,
                "baseLayer": 0,
                "layerCount": 1,
                "oldLayout": "COLOR_ATTACHMENT",
                "newLayout": "SHADER_READ_ONLY",
                "srcAccessMask": [
                  "COLOR_ATTACHMENT_WRITE"
                ],
                "dstAccessMask": []
              }
            ],
            "bufferBarriers": []
          },
          {
            "id": "g3",
            "type": "barrier",
            "srcStageMask": [
              "EARLY_FRAGMENT_TESTS"
            ],
            "dstStageMask": [
              "FRAGMENT_SHADER"
            ],
            "memoryBarriers": [
              {
                "srcAccessMask": [],
                "dstAccessMask": [
                  "SHADER_READ"
                ]
              }
            ],
            "imageBarriers": [],
            "bufferBarriers": []
          },
          {
            "id": "g4",
            "type": "draw",
            "accesses": [
              {
                "resource": "img_albedo",
                "mip": 0,
                "layer": 0,
                "stage": "FRAGMENT_SHADER",
                "access": "SHADER_READ",
                "layout": "SHADER_READ_ONLY"
              }
            ]
          }
        ]
      }
    ]
  }
};
