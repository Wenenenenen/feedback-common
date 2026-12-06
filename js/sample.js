/* 自动生成：题给样例 graphics_compute_basic.json（descriptor-perturb-cases.zip）。请勿手改。 */
window.DP_SAMPLE = {
  "min_offset_alignment": 256,
  "push_constant_size": 128,
  "set_layouts": {
    "SL_CAM": {
      "bindings": [
        {
          "binding": 0,
          "type": "UNIFORM_BUFFER",
          "count": 1,
          "stages": [
            "VERTEX",
            "FRAGMENT"
          ]
        }
      ]
    },
    "SL_MAT": {
      "bindings": [
        {
          "binding": 0,
          "type": "UNIFORM_BUFFER_DYNAMIC",
          "count": 1,
          "stages": [
            "FRAGMENT"
          ]
        },
        {
          "binding": 1,
          "type": "SAMPLED_IMAGE",
          "count": 1,
          "stages": [
            "FRAGMENT"
          ]
        }
      ]
    },
    "SL_COMP": {
      "bindings": [
        {
          "binding": 0,
          "type": "STORAGE_BUFFER",
          "count": 1,
          "stages": [
            "COMPUTE"
          ]
        }
      ]
    }
  },
  "pipeline_layouts": {
    "PL_G_A": {
      "set_layouts": [
        "SL_CAM",
        "SL_MAT"
      ],
      "push_ranges": [
        {
          "stages": [
            "VERTEX"
          ],
          "offset": 0,
          "size": 16
        }
      ]
    },
    "PL_G_B": {
      "set_layouts": [
        "SL_CAM",
        "SL_MAT"
      ],
      "push_ranges": [
        {
          "stages": [
            "VERTEX",
            "FRAGMENT"
          ],
          "offset": 0,
          "size": 32
        }
      ]
    },
    "PL_C": {
      "set_layouts": [
        "SL_COMP"
      ],
      "push_ranges": [
        {
          "stages": [
            "COMPUTE"
          ],
          "offset": 0,
          "size": 16
        }
      ]
    }
  },
  "pipelines": {
    "P_G_A": {
      "bind_point": "GRAPHICS",
      "layout": "PL_G_A",
      "used_bindings": [
        {
          "set": 0,
          "binding": 0,
          "stages": [
            "VERTEX"
          ]
        },
        {
          "set": 1,
          "binding": 1,
          "stages": [
            "FRAGMENT"
          ]
        }
      ],
      "used_push_ranges": [
        {
          "stages": [
            "VERTEX"
          ],
          "offset": 0,
          "size": 16
        }
      ]
    },
    "P_G_B": {
      "bind_point": "GRAPHICS",
      "layout": "PL_G_B",
      "used_bindings": [
        {
          "set": 0,
          "binding": 0,
          "stages": [
            "VERTEX"
          ]
        },
        {
          "set": 1,
          "binding": 0,
          "stages": [
            "FRAGMENT"
          ]
        }
      ],
      "used_push_ranges": [
        {
          "stages": [
            "FRAGMENT"
          ],
          "offset": 16,
          "size": 16
        }
      ]
    },
    "P_C": {
      "bind_point": "COMPUTE",
      "layout": "PL_C",
      "used_bindings": [
        {
          "set": 0,
          "binding": 0,
          "stages": [
            "COMPUTE"
          ]
        }
      ],
      "used_push_ranges": [
        {
          "stages": [
            "COMPUTE"
          ],
          "offset": 0,
          "size": 16
        }
      ]
    }
  },
  "descriptor_sets": {
    "DS_CAM": {
      "layout": "SL_CAM",
      "dynamic_ranges": []
    },
    "DS_MAT": {
      "layout": "SL_MAT",
      "dynamic_ranges": [
        {
          "binding": 0,
          "range": 128,
          "buffer_size": 1024
        }
      ]
    },
    "DS_COMP": {
      "layout": "SL_COMP",
      "dynamic_ranges": []
    }
  },
  "commands": [
    {
      "op": "bind_pipeline",
      "pipeline": "P_G_A"
    },
    {
      "op": "bind_descriptor_sets",
      "bind_point": "GRAPHICS",
      "layout": "PL_G_A",
      "first_set": 0,
      "sets": [
        "DS_CAM",
        "DS_MAT"
      ],
      "dynamic_offsets": [
        256
      ]
    },
    {
      "op": "push_constants",
      "bind_point": "GRAPHICS",
      "layout": "PL_G_A",
      "stages": [
        "VERTEX"
      ],
      "offset": 0,
      "size": 16
    },
    {
      "op": "draw"
    },
    {
      "op": "bind_pipeline",
      "pipeline": "P_C"
    },
    {
      "op": "bind_descriptor_sets",
      "bind_point": "COMPUTE",
      "layout": "PL_C",
      "first_set": 0,
      "sets": [
        "DS_COMP"
      ],
      "dynamic_offsets": []
    },
    {
      "op": "push_constants",
      "bind_point": "COMPUTE",
      "layout": "PL_C",
      "stages": [
        "COMPUTE"
      ],
      "offset": 0,
      "size": 16
    },
    {
      "op": "dispatch"
    },
    {
      "op": "draw"
    },
    {
      "op": "bind_pipeline",
      "pipeline": "P_G_B"
    },
    {
      "op": "push_constants",
      "bind_point": "GRAPHICS",
      "layout": "PL_G_B",
      "stages": [
        "FRAGMENT"
      ],
      "offset": 16,
      "size": 16
    },
    {
      "op": "draw"
    }
  ]
};
