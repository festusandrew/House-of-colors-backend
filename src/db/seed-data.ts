/** The catalogue the website shipped with. Used only to fill an empty database. */
export const products = [
  {
    key: "utility",
    name: "The Utility Overshirt",
    subtitle: "Heavyweight Cotton Layer",
    category: "Shirts",
    price: 44000,
    color: "Burnt Orange",
    colorHex: "#CC4E18",
    fit: "Boxy",
    sizes: [
      "XS",
      "S",
      "M",
      "L",
      "XL"
    ],
    collections: [
      "Street Staples"
    ],
    description: "A structured cotton overshirt with an easy everyday silhouette.",
    gallery: [
      "utility"
    ],
    isBestSeller: true
  },
  {
    key: "column",
    name: "The Cobalt Set",
    subtitle: "Coordinated Shirt & Trouser",
    category: "Matching Sets",
    price: 78000,
    color: "Cobalt",
    colorHex: "#1142B8",
    fit: "Relaxed",
    sizes: [
      "XS",
      "S",
      "M",
      "L",
      "XL"
    ],
    collections: [
      "In Full Color"
    ],
    description: "An expressive cobalt coordination cut for easy movement.",
    gallery: [
      "column"
    ],
    isNew: true
  },
  {
    key: "midi",
    name: "The Ivory Midi Dress",
    subtitle: "Cotton Poplin Sundress",
    category: "Dresses",
    price: 62500,
    color: "Ivory",
    colorHex: "#EFECE3",
    fit: "Fitted",
    sizes: [
      "XS",
      "S",
      "M",
      "L",
      "XL"
    ],
    collections: [
      "The Occasion Edit"
    ],
    description: "A clean cotton poplin midi with considered tailoring.",
    gallery: [
      "midi"
    ],
    isBestSeller: true
  },
  {
    key: "pleat",
    name: "The Relaxed Trouser",
    subtitle: "Double-Pleat Straight Leg",
    category: "Trousers",
    price: 42000,
    color: "Olive",
    colorHex: "#555E3A",
    fit: "Relaxed",
    sizes: [
      "XS",
      "S",
      "M",
      "L",
      "XL"
    ],
    collections: [
      "Everyday Essentials"
    ],
    description: "A relaxed double-pleat trouser for repeat wear.",
    gallery: [
      "pleat"
    ]
  },
  {
    key: "tee",
    name: "The Studio Tee",
    subtitle: "Heavyweight Boxy Crew",
    category: "Shirts",
    price: 24000,
    color: "Ink Navy",
    colorHex: "#1D2940",
    fit: "Boxy",
    sizes: [
      "XS",
      "S",
      "M",
      "L",
      "XL"
    ],
    collections: [
      "Everyday Essentials"
    ],
    description: "A substantial everyday tee with a boxy studio cut.",
    gallery: [
      "tee"
    ],
    isBestSeller: true
  },
  {
    key: "linen",
    name: "The Linen Camp Shirt",
    subtitle: "Relaxed Open-Collar Shirt",
    category: "Shirts",
    price: 38000,
    color: "Sand",
    colorHex: "#CBB99B",
    fit: "Relaxed",
    sizes: [
      "XS",
      "S",
      "M",
      "L",
      "XL"
    ],
    collections: [
      "Everyday Essentials"
    ],
    description: "A breathable linen camp shirt in soft sand.",
    gallery: [
      "linen"
    ],
    isNew: true
  }
];

export const collections = [
  {
    slug: "in-full-color",
    name: "In Full Color",
    tagline: "Saturated cobalt and burnt orange, cut in easy architectural shapes.",
    image: "contrast"
  },
  {
    slug: "everyday-essentials",
    name: "Everyday Essentials",
    tagline: "Relaxed trousers, heavyweight tees, and breathable linen.",
    image: "essentials"
  },
  {
    slug: "occasion-edit",
    name: "The Occasion Edit",
    tagline: "Distinctive dresses and coordinated tailoring.",
    image: "occasion"
  },
  {
    slug: "street-staples",
    name: "Street Staples",
    tagline: "Easy layers and sharp volume for the city.",
    image: "street"
  }
];

export const stories = [
  {
    slug: "an-eye-for-color",
    title: "An Eye for Color",
    kicker: "Inspiration",
    summary: "Burnt orange, raw concrete and late sun: how the city sets our palette.",
    image: "street",
    alt: "A man in a burnt orange overshirt in front of concrete terraces",
    secondImage: "studio",
    secondAlt: "A sculptural orange top against a terracotta wall",
    sections: [
      {
        heading: "Start with the light",
        body: [
          "Afternoon light in Abuja does half the work. It warms concrete, deepens blue and turns orange into something close to fire. Our palette starts there, with colours chosen for how they look outdoors at four o’clock.",
          "Burnt orange came first. It holds its own against grey architecture and sits easily beside white, sand and denim."
        ]
      },
      {
        heading: "Let one colour lead",
        body: [
          "A strong colour needs space around it. Wear the Utility Overshirt open over a plain white tee, keep the trousers pale, and leave the rest alone."
        ]
      }
    ],
    productKeys: [
      "utility",
      "tee",
      "linen"
    ]
  },
  {
    slug: "made-to-mix",
    title: "Made to Mix",
    kicker: "Styling",
    summary: "Cobalt with orange, olive with ivory. Four pairings worth trying.",
    image: "contrast",
    alt: "A cobalt sleeve beside draped orange fabric",
    secondImage: "cobalt",
    secondAlt: "A cobalt look against a deep blue wall",
    sections: [
      {
        heading: "Opposites work",
        body: [
          "Cobalt and burnt orange sit across from each other on the colour wheel, which is why each looks brighter beside the other. Use one as the outfit and the other as the accent."
        ]
      },
      {
        heading: "Quiet pairs",
        body: [
          "Olive and ivory is the gentler version of the same idea. So is ink navy with sand: enough contrast to look considered, soft enough for every day."
        ]
      },
      {
        heading: "Break up the set",
        body: [
          "The Cobalt Set is cut as a pair, but the shirt works over ivory trousers and the trousers work with a navy tee. Two pieces, several outfits."
        ]
      }
    ],
    productKeys: [
      "column",
      "utility",
      "pleat"
    ]
  },
  {
    slug: "good-on-repeat",
    title: "Good on Repeat",
    kicker: "Everyday",
    summary: "The case for a small wardrobe you actually wear.",
    image: "essentials",
    alt: "Two people in olive and ivory clothing against a pink wall",
    secondImage: "tailoring",
    secondAlt: "Relaxed tailoring in sand and olive at dusk",
    sections: [
      {
        heading: "Fewer, better",
        body: [
          "Some clothes come out for occasions. Others come out on Monday, again on Wednesday, and somehow end up in every photo. We design for the second kind."
        ]
      },
      {
        heading: "Three to begin with",
        body: [
          "A heavyweight tee, a relaxed trouser and a linen shirt will cover most weeks. Each works with the other two, so getting dressed takes a minute."
        ]
      }
    ],
    productKeys: [
      "tee",
      "pleat",
      "linen"
    ]
  }
];
